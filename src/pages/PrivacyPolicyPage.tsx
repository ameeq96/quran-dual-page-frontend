import React from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, appBackgroundClass, cn } from '../components/ui';

const sections = [
  {
    title: 'Optional Android app analytics',
    body: (
      <>
        <p>
          Android versions offering Optional app analytics leave it off until
          you enable it in the app Settings. If enabled, Google Analytics for
          Firebase receives general session and engagement events, an app-instance
          identifier, app/device information, language and approximate regional
          information derived from network requests. This is optional and is
          not anonymous data. Core reading works without enabling it.
        </p>
        <p>
          If you allow the current analytics choice, we also measure fixed screen
          and control identifiers, feature interactions, foreground screen and
          reader-session duration, interface language, theme and standard edition
          preferences, and technical results such as playback or download failures.
          A button callback returning is not proof that a task succeeded; confirmed
          technical results are measured separately.
        </p>
        <p>
          We do not send Surah/Ayah selections, reading page numbers, search text,
          AI prompts or answers, prayer records, location settings, notes,
          recordings, family profile information, room invitations, account
          details or user IDs to Analytics. Data is associated with a resettable
          app-instance identifier; it is not anonymous. Manual screen measurement
          replaces automatic screen reporting. Advertising-ID collection,
          advertising storage, advertising user-data consent and personalized
          advertising signals remain disabled. Expanded measurement requires the
          updated choice; an older general-session opt-in does not enable it
          automatically. This feature does not enable Firebase Analytics on the website.
        </p>
        <p>
          Turn Optional app analytics off in the app Settings to stop collection
          and reset the local Analytics app-instance identity. This does not
          itself delete events already processed by Google. For privacy requests,
          contact admin@opplexify.com. See{' '}
          <a href="https://policies.google.com/privacy">Google's Privacy Policy</a>{' '}
          and <a href="https://firebase.google.com/support/privacy">Firebase privacy information</a>.
        </p>
      </>
    ),
  },
  {
    title: '1. Organization publisher',
    body: (
      <>
        <p>
          Quran Pak Dual Page Reader is published by Opplexify through an
          organization developer account. In this Privacy Policy, "we", "us",
          and "our" refer to Opplexify and the services operated for this app.
        </p>
        <ul className="list-disc pl-5">
          <li>
            <strong>Organization / publisher:</strong> Opplexify
          </li>
          <li>
            <strong>Developer account type:</strong> Organization
          </li>
          <li>
            <strong>App package:</strong> com.opplexify.quranpakdualpagereader
          </li>
          <li>
            <strong>Primary service domain:</strong> https://quran.opplexify.com
          </li>
        </ul>
      </>
    ),
  },
  {
    title: '2. Information we collect',
    body: (
      <>
        <p>
          The app is designed primarily as a Quran reading application.
          Depending on the features you use, the app may process the following
          categories of data:
        </p>
        <ul className="list-disc pl-5">
          <li>
            <strong>Reading and app interaction data:</strong> current page,
            last page, reading history, reading plan, hifz progress, and similar
            app usage state.
          </li>
          <li>
            <strong>User-generated content:</strong> bookmarks, page notes,
            favorites, backup exports, and AI prompts or typed questions you
            enter.
          </li>
          <li>
            <strong>Device or other identifiers:</strong> a generated sync
            client or device identifier used to restore or sync reader state.
          </li>
          <li>
            <strong>Audio usage data:</strong> selected reciter, selected surah,
            playback state, and optional downloaded audio files stored on your
            device.
          </li>
        </ul>
      </>
    ),
  },
  {
    title: 'Optional Android install measurement',
    body: (
      <>
        <p>On supported fresh Android installs, Optional install measurement is off by default. If you enable it in app Settings, Meta receives an install event to measure ad performance. The SDK may send an app instance identifier, basic app and device information, and Google Play install referral information. Meta also receives network information such as your IP address when the app connects.</p>
        <p>This choice is separate from Google Analytics for Firebase. Advertising ID collection and automatic event logging are disabled for this integration. Quran reading activity, prayer activity and search terms are not sent to Meta through install measurement. You can use the core reading features without opting in.</p>
        <p>You can turn off Optional install measurement in app Settings to stop future install measurement requests. Turning it off does not erase data already received by Meta. See{' '}<a href="https://www.facebook.com/privacy/policy/">Meta’s Privacy Policy</a>.</p>
      </>
    ),
  },
  {
    title: '3. Information we do not intentionally collect',
    body: (
      <p>
        Based on the current app features, we do not intentionally collect your
        precise location, contacts, calendar data, phone number, payment
        information, health data, photos, videos, or advertising identifiers for
        ad targeting.
      </p>
    ),
  },
  {
    title: '4. How we use data',
    body: (
      <ul className="list-disc pl-5">
        <li>To remember your reading position and app settings.</li>
        <li>To save bookmarks, notes, favorites, and hifz review state.</li>
        <li>To enable optional cloud sync and restore features.</li>
        <li>
          To provide optional AI tools using your page context and question
          input.
        </li>
        <li>
          To provide Quran content, tafsir excerpts, insights, and audio
          recitation features.
        </li>
      </ul>
    ),
  },
  {
    title: '5. When data is sent off your device',
    body: (
      <ul className="list-disc pl-5">
        <li>
          If you enable cloud sync, reader state may be sent to the app backend.
        </li>
        <li>
          If you use AI Studio or related AI tools, your typed input and current
          page context may be sent to the configured admin AI service.
        </li>
          <li>
            Voice control starts only after you enable the microphone and accept the disclosure.
            Short command recordings are sent to the Quran server for English, Urdu and Arabic
            speech recognition, processed in memory and not saved. Recognized commands and
            available control labels are sent to the backend Ollama service. Labels can include
            names you added; input-field values are not collected for this catalogue. Microphone
            audio is not sent to Ollama. The microphone can remain active during recitation;
            headphones reduce playback being recognized as a command. Stop the microphone or
            leave the app to end capture. Sensitive actions require confirmation. Audio and
            command text are not saved in the app database. Normal technical connection logs
            may still be processed.
          </li>
        <li>
          If you stream recitation or fetch online Quran content, network
          requests may be made to supported content providers.
        </li>
      </ul>
    ),
  },
  {
    title: '6. Data sharing and service providers',
    body: (
      <>
        <p>
          We do not sell user data. When you opt in to Android install measurement, we share the install information described above with Meta to measure ad performance. The app may communicate with the following services
          depending on feature use and configuration:
        </p>
        <ul className="list-disc pl-5">
          <li>
            <strong>Opplexify admin services</strong> for configuration, sync,
            remote datasets, and AI proxy features.
          </li>
          <li>
            <strong>Quran content providers</strong> such as Quran.com APIs for
            chapters, tafsir, recitation metadata, and audio resources.
          </li>
        </ul>
        <div className="mt-4 rounded-[18px] border-l-4 border-[#d8b15c] bg-[rgba(216,177,92,0.12)] px-4 py-3 text-sm leading-6 text-[#4d5d5b]">
          Service providers may process data only to operate, secure, support,
          or improve the app features described in this policy.
        </div>
      </>
    ),
  },
  {
    title: '7. Data storage and retention',
    body: (
      <>
        <p>
          Many settings and reader features are stored locally on your device
          using on-device storage.
        </p>
        <p>
          If you use optional sync features, data may also be retained on the
          configured backend for backup and restore purposes. If you export a
          backup file, the exported file remains where you save or share it.
        </p>
        <p>
          We retain backend data only for as long as needed to provide the
          feature, comply with legal obligations, resolve disputes, prevent
          abuse, or maintain service security.
        </p>
      </>
    ),
  },
  {
    title: '8. Your choices and deletion requests',
    body: (
      <ul className="list-disc pl-5">
        <li>
          You can use the app in local-only mode for many core reading features.
        </li>
        <li>
          You can choose whether to enable cloud sync related functionality.
        </li>
        <li>
          You can delete bookmarks, notes, favorites, downloaded audio, and
          other local app state from within the app or by clearing app storage
          on your device.
        </li>
        <li>
          You can choose whether to submit text to AI tools by deciding whether
          to use those features.
        </li>
        <li>
          You may request deletion of backend sync data associated with your app
          device/client identifier through the support contact listed on the app
          store or the official Opplexify support channel.
        </li>
      </ul>
    ),
  },
  {
    title: '9. International processing',
    body: (
      <p>
        Opplexify and its service providers may process information in countries
        where the app backend, hosting, or support systems operate. We take
        reasonable steps to protect information according to this policy
        wherever it is processed.
      </p>
    ),
  },
  {
    title: '10. Security',
    body: (
      <p>
        We take reasonable steps to protect information processed by the app.
        However, no method of storage or transmission is completely secure, and
        we cannot guarantee absolute security.
      </p>
    ),
  },
  {
    title: '11. Children',
    body: (
      <p>
        The app is a general-use Quran reading application. If you believe data
        was provided inappropriately, contact the publisher so the issue can be
        reviewed.
      </p>
    ),
  },
  {
    title: '12. Changes to this Privacy Policy',
    body: (
      <p>
        We may update this Privacy Policy from time to time. Updated versions
        will be posted at this same URL with a revised effective date.
      </p>
    ),
  },
  {
    title: '13. Contact',
    body: (
      <p>
        For privacy-related questions, contact the publisher through the support
        contact provided for Quran Pak Dual Page Reader on Google Play or your
        official Opplexify support channel.
      </p>
    ),
  },
  {
    title: '14. Optional Ustad/student lessons',
    body: (
      <>
        <p>
          Lessons are optional and require a registered reader account. A teacher
          creates a private invitation and the student chooses whether to accept.
          We store the display names you choose, the connection, Sabaq, Sabqi or
          Manzil assignments, edition and page references, instructions, dates,
          submission status and teacher feedback to operate this feature.
        </p>
        <p>
          Recording starts only after you choose Record and allow microphone
          access on a supported device or browser. You can preview a clip before
          choosing Send to teacher. Clips are limited to 60 seconds and 8 MB.
          Opening Lessons does not automatically upload your reader backup,
          private notes, bookmarks or existing local recordings.
        </p>
        <p>
          When you send a clip, its audio and assignment details are stored on
          the app backend. The linked teacher can listen and provide feedback
          while the connection is active. Audio is accessed through authenticated
          requests rather than public download links. This feature does not
          automatically transcribe recordings or submit them for AI scoring.
        </p>
        <p>
          Server audio storage is limited to 100 MB per student. Access to a
          submitted clip expires after 30 days, and expired or deleted files are
          removed during service cleanup. Saved local drafts remain on your device
          until you delete them or clear the app's storage.
        </p>
        <p>
          Either participant can revoke a connection. Revocation stops future
          teacher access through the service and cancels pending uploads. A
          student can delete their submitted audio. Revoking access cannot recall
          a copy that a recipient has already saved outside the service.
          Connection, assignment and review records may remain as lesson history
          or revocation records under the retention purposes described above.
        </p>
      </>
    ),
  },
  {
    title: '15. Optional page problem reports',
    body: (
      <p>
        Choosing Send report sends the selected Mushaf edition and page, issue
        type, optional description and a random report identifier to our admin
        service for review. Pending reports are saved on your device when they
        cannot be sent and can be retried. Include page details only, rather
        than private notes or personal information.
      </p>
    ),
  },
] as const;

export default function PrivacyPolicyPage() {
  return (
    <div className={cn(appBackgroundClass, 'px-4 py-4 xl:px-6 xl:py-6')}>
      <div className="mx-auto grid max-w-[1080px] gap-6">
        <Card className="grid gap-5 overflow-hidden rounded-[32px] border border-white/90 bg-[radial-gradient(circle_at_right_top,rgba(15,118,110,0.16),transparent_28%),linear-gradient(160deg,rgba(255,255,255,0.98),rgba(255,248,237,0.92))] p-7 xl:p-9">
          <div className="inline-flex w-fit items-center rounded-full bg-[rgba(15,118,110,0.1)] px-4 py-2 text-[0.8rem] font-bold uppercase tracking-[0.14em] text-[#0f766e]">
            Privacy Policy
          </div>
          <div className="grid gap-3">
            <h1 className="m-0 text-[2.1rem] font-semibold leading-tight text-[#102042] xl:text-[3rem]">
              Quran Pak Dual Page Reader
            </h1>
            <p className="m-0 max-w-[760px] text-[1.02rem] leading-7 text-[#59716a]">
              This Privacy Policy explains how Quran Pak Dual Page Reader
              collects, uses, stores, and protects information when you use the
              mobile app and related services.
            </p>
          </div>
          <div className="flex flex-wrap gap-3 text-sm text-[#59716a]">
            <span className="rounded-[16px] border border-[rgba(15,42,39,0.12)] bg-white/75 px-4 py-2.5">
              Effective date: December 12, 2026
            </span>
            <span className="rounded-[16px] border border-[rgba(15,42,39,0.12)] bg-white/75 px-4 py-2.5">
              Package: com.opplexify.quranpakdualpagereader
            </span>
            <span className="rounded-[16px] border border-[rgba(15,42,39,0.12)] bg-white/75 px-4 py-2.5">
              Publisher: Opplexify
            </span>
            <span className="rounded-[16px] border border-[rgba(15,42,39,0.12)] bg-white/75 px-4 py-2.5">
              Account type: Organization
            </span>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link to="/login">
              <Button variant="ghost">Back to admin login</Button>
            </Link>
          </div>
        </Card>

        <div className="grid gap-5">
          {sections.map((section) => (
            <Card key={section.title} className="grid gap-4 p-6 xl:p-7">
              <h2 className="m-0 text-[1.22rem] font-semibold text-[#102042]">
                {section.title}
              </h2>
              <div className="grid gap-3 text-[1rem] leading-7 text-[#314645]">
                {section.body}
              </div>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
