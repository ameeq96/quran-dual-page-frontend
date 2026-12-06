import bcrypt from 'bcryptjs';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { Repository } from 'typeorm';
import { AppUser } from '../entities/app_user.entity.js';
import { HttpError } from '../errors.js';

const AUTH_KEY = '__readerSyncAuth';
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const PAIR_TTL_MS = 5 * 60_000;
const MAX_PAIRS = 512;
const MAX_RATE_KEYS = 1024;

type RecordValue = Record<string, unknown>;
type Lock = <T>(deviceId: string, run: (repo: Repository<AppUser>) => Promise<T>) => Promise<T>;
type Pairing = { deviceId: string; tokenHash: string; expiresAt: number; encryptedToken: string };
type RateWindow = { expiresAt: number; attempts: number };
type Account = { version: 1; passwordHash: string; recoveryHash: string; salt: string };

export type ReaderAccountOptions = {
  secret?: string;
  now?: () => number;
};

export class ReaderAccountService {
  private readonly now: () => number;
  private readonly secret: string;
  private readonly pairings = new Map<string, Pairing>();
  private readonly rateWindows = new Map<string, RateWindow>();
  private dummyPasswordHash?: Promise<string>;

  constructor(
    private readonly repo: Repository<AppUser>,
    private readonly withLock: Lock,
    private readonly invalidateCaches: () => void,
    options: ReaderAccountOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.secret = options.secret ?? process.env.READER_ACCOUNT_SECRET ?? process.env.JWT_SECRET ?? '';
  }

  async status(deviceId: unknown, token?: string) {
    this.requireSecret();
    const user = await this.owner(this.repo, this.deviceId(deviceId), this.tokenHash(token));
    const account = this.account(user);
    return { success: true, email: account ? user.email : null, recoveryEnabled: !!account };
  }

  async authorizeFeature(deviceId: unknown, token?: string): Promise<{ userId: number }> {
    this.requireSecret();
    const user = await this.owner(this.repo, this.deviceId(deviceId), this.tokenHash(token));
    if (!this.account(user)) throw new HttpError(403, 'Sign in to a registered reader account to use private lessons.');
    return { userId: user.id };
  }

  async register(payload: unknown, token?: string) {
    this.requireSecret();
    const input = this.input(payload);
    const deviceId = this.deviceId(input.deviceId);
    const email = this.email(input.email);
    const password = this.password(input.password);
    const providedHash = this.tokenHash(token);
    this.limit('register:' + deviceId, 5, 15 * 60_000);
    try {
      return await this.withLock(deviceId, async (repo) => {
        const user = await this.owner(repo, deviceId, providedHash);
        if (user.email || this.account(user) || await repo.findOne({ where: { email } })) {
          throw new HttpError(409, 'Unable to create this reader account.');
        }
        const recoveryKey = this.newCredential();
        const account: Account = {
          version: 1,
          passwordHash: await bcrypt.hash(password, 12),
          recoveryHash: this.hash(recoveryKey),
          salt: this.newCredential(),
        };
        user.email = email;
        const nextToken = this.accountToken(deviceId, account);
        this.saveAuth(user, account, nextToken);
        await repo.save(user);
        this.clearPairings(deviceId);
        this.invalidateCaches();
        return { success: true, deviceId, token: nextToken, email, recoveryKey };
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY') {
        throw new HttpError(409, 'Unable to create this reader account.');
      }
      throw error;
    }
  }

  async login(payload: unknown) {
    this.requireSecret();
    const input = this.input(payload);
    const email = this.email(input.email);
    const password = this.password(input.password);
    this.limit('login:' + this.hash(email), 8, 15 * 60_000);
    const user = await this.repo.findOne({ where: { email } });
    const account = user && this.account(user);
    const passwordHash = account?.passwordHash ?? await this.invalidPasswordHash();
    const valid = await bcrypt.compare(password, passwordHash);
    if (!user?.deviceId || !user.active || !account || !valid) throw this.unauthorized();
    return this.withLock(user.deviceId, async (repo) => {
      const current = await repo.findOne({ where: { id: user.id } });
      const currentAccount = current && this.account(current);
      if (!current?.active || !current.deviceId || current.email !== email ||
          !currentAccount || currentAccount.passwordHash !== account.passwordHash || currentAccount.salt !== account.salt) {
        throw this.unauthorized();
      }
      const token = this.accountToken(current.deviceId, currentAccount);
      await this.owner(repo, current.deviceId, this.hash(token));
      return { success: true, deviceId: current.deviceId, token, email: current.email };
    });
  }

  async recover(payload: unknown) {
    this.requireSecret();
    const input = this.input(payload);
    const email = this.email(input.email);
    const recoveryKey = this.credential(input.recoveryKey);
    const password = this.password(input.password);
    this.limit('recover:' + this.hash(email), 5, 15 * 60_000);
    const user = await this.repo.findOne({ where: { email } });
    if (!user?.deviceId) throw this.unauthorized();
    return this.withLock(user.deviceId, async (repo) => {
      const current = await repo.findOne({ where: { id: user.id } });
      const account = current && this.account(current);
      if (!current?.active || !current.deviceId || current.email !== email || !account ||
          !this.equalHash(account.recoveryHash, this.hash(recoveryKey))) throw this.unauthorized();
      const nextRecoveryKey = this.newCredential();
      const nextAccount: Account = {
        version: 1,
        passwordHash: await bcrypt.hash(password, 12),
        recoveryHash: this.hash(nextRecoveryKey),
        salt: this.newCredential(),
      };
      const token = this.accountToken(current.deviceId, nextAccount);
      this.saveAuth(current, nextAccount, token);
      await repo.save(current);
      this.clearPairings(current.deviceId);
      this.invalidateCaches();
      return { success: true, deviceId: current.deviceId, token, email, recoveryKey: nextRecoveryKey };
    });
  }

  async createPairing(payload: unknown, token?: string) {
    this.requireSecret();
    const input = this.input(payload);
    const deviceId = this.deviceId(input.deviceId);
    const tokenHash = this.tokenHash(token);
    this.limit('pair-create:' + deviceId, 12, 15 * 60_000);
    return this.withLock(deviceId, async (repo) => {
      await this.owner(repo, deviceId, tokenHash);
      this.prune();
      this.clearPairings(deviceId);
      if (this.pairings.size >= MAX_PAIRS) throw new HttpError(503, 'Device pairing is busy. Try again.');
      const code = this.newCredential();
      const expiresAt = this.now() + PAIR_TTL_MS;
      const encryptedToken = this.encryptToken(token!, deviceId, tokenHash, expiresAt);
      this.pairings.set(this.hash(code), { deviceId, tokenHash, expiresAt, encryptedToken });
      return { success: true, code, expiresAt: new Date(expiresAt).toISOString() };
    });
  }

  async redeemPairing(payload: unknown) {
    this.requireSecret();
    const code = this.credential(this.input(payload).code);
    this.prune();
    const codeHash = this.hash(code);
    const pairing = this.pairings.get(codeHash);
    if (!pairing || pairing.expiresAt <= this.now()) throw this.unauthorized();
    return this.withLock(pairing.deviceId, async (repo) => {
      if (this.pairings.get(codeHash) !== pairing || pairing.expiresAt <= this.now()) throw this.unauthorized();
      const user = await this.owner(repo, pairing.deviceId, pairing.tokenHash);
      const token = this.decryptToken(pairing);
      if (pairing.expiresAt <= this.now() || !this.equalHash(this.hash(token), pairing.tokenHash)) throw this.unauthorized();
      this.pairings.delete(codeHash);
      return { success: true, deviceId: pairing.deviceId, token, email: user.email };
    });
  }

  async cancelPairing(payload: unknown, token?: string) {
    this.requireSecret();
    const deviceId = this.deviceId(this.input(payload).deviceId);
    const tokenHash = this.tokenHash(token);
    return this.withLock(deviceId, async (repo) => {
      await this.owner(repo, deviceId, tokenHash);
      this.clearPairings(deviceId);
      return { success: true };
    });
  }

  private requireSecret() {
    if (Buffer.byteLength(this.secret, 'utf8') < 32) {
      throw new HttpError(503, 'Reader accounts and pairing are not configured.');
    }
  }

  private input(value: unknown): RecordValue {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid reader account request.');
    return value as RecordValue;
  }

  private deviceId(value: unknown) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(value.trim())) throw new HttpError(400, 'Invalid reader account request.');
    return value.trim().toLowerCase();
  }

  private email(value: unknown) {
    if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
      throw new HttpError(400, 'Enter a valid email address.');
    }
    return value.trim().toLowerCase();
  }

  private password(value: unknown) {
    if (typeof value !== 'string' || value.length < 12 || Buffer.byteLength(value, 'utf8') > 72) {
      throw new HttpError(400, 'Use a password with at least 12 characters and at most 72 UTF-8 bytes.');
    }
    return value;
  }

  private credential(value: unknown) {
    if (typeof value !== 'string' || !CREDENTIAL.test(value)) throw this.unauthorized();
    return value;
  }

  private tokenHash(token: unknown) { return this.hash(this.credential(token)); }
  private hash(value: string) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
  private newCredential() { return randomBytes(32).toString('base64url'); }
  private unauthorized() { return new HttpError(401, 'Unable to authorize this reader account.'); }

  private equalHash(expected: unknown, actual: string) {
    return typeof expected === 'string' && HASH.test(expected) && HASH.test(actual) &&
      timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'));
  }

  private rawPayload(user: AppUser): RecordValue {
    try {
      const value: unknown = JSON.parse(user.syncPayloadJson || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
    } catch { return {}; }
  }

  private auth(user: AppUser): RecordValue {
    const value = this.rawPayload(user)[AUTH_KEY];
    return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
  }

  private account(user: AppUser): Account | null {
    const value = this.auth(user).account;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const account = value as RecordValue;
    if (account.version !== 1 || typeof account.passwordHash !== 'string' ||
        !/^\$2[aby]\$(?:1[2-9]|2\d|3[01])\$[./A-Za-z0-9]{53}$/.test(account.passwordHash) ||
        typeof account.recoveryHash !== 'string' || !HASH.test(account.recoveryHash) ||
        typeof account.salt !== 'string' || !CREDENTIAL.test(account.salt)) return null;
    return account as Account;
  }

  private async owner(repo: Repository<AppUser>, deviceId: string, providedHash: string) {
    const users = await repo.find({ where: { deviceId } });
    const user = users.length === 1 ? users[0] : null;
    if (!user?.active || this.auth(user).version !== 1 || !this.equalHash(this.auth(user).tokenHash, providedHash)) throw this.unauthorized();
    return user;
  }

  private accountToken(deviceId: string, account: Account) {
    return createHmac('sha256', this.secret).update('quran-reader-account-token-v1\0' + deviceId + '\0' + account.salt, 'utf8').digest('base64url');
  }

  private saveAuth(user: AppUser, account: Account, token: string) {
    user.syncPayloadJson = JSON.stringify({ ...this.rawPayload(user), [AUTH_KEY]: { ...this.auth(user), version: 1, tokenHash: this.hash(token), account } });
  }

  private encryptionKey() {
    return createHmac('sha256', this.secret).update('quran-reader-pairing-encryption-v1', 'utf8').digest();
  }

  private pairingAad(deviceId: string, tokenHash: string, expiresAt: number) {
    return Buffer.from(deviceId + '\0' + tokenHash + '\0' + expiresAt, 'utf8');
  }

  private encryptToken(token: string, deviceId: string, tokenHash: string, expiresAt: number) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    cipher.setAAD(this.pairingAad(deviceId, tokenHash, expiresAt));
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  private decryptToken(pairing: Pairing) {
    try {
      const encrypted = Buffer.from(pairing.encryptedToken, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey(), encrypted.subarray(0, 12));
      decipher.setAuthTag(encrypted.subarray(12, 28));
      decipher.setAAD(this.pairingAad(pairing.deviceId, pairing.tokenHash, pairing.expiresAt));
      return this.credential(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8'));
    } catch { throw this.unauthorized(); }
  }

  private clearPairings(deviceId: string) {
    for (const [key, value] of this.pairings) if (value.deviceId === deviceId) this.pairings.delete(key);
  }

  private prune() {
    const now = this.now();
    for (const [key, value] of this.pairings) if (value.expiresAt <= now) this.pairings.delete(key);
    for (const [key, value] of this.rateWindows) if (value.expiresAt <= now) this.rateWindows.delete(key);
  }

  private limit(key: string, max: number, windowMs: number) {
    this.prune();
    let window = this.rateWindows.get(key);
    if (!window) {
      if (this.rateWindows.size >= MAX_RATE_KEYS) throw new HttpError(429, 'Too many account attempts. Try again later.');
      window = { expiresAt: this.now() + windowMs, attempts: 0 };
      this.rateWindows.set(key, window);
    }
    if (++window.attempts > max) throw new HttpError(429, 'Too many account attempts. Try again later.');
  }

  private invalidPasswordHash() {
    return this.dummyPasswordHash ??= bcrypt.hash('invalid-reader-account-password', 12);
  }
}
