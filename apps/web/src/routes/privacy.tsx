import { createFileRoute } from "@tanstack/react-router";

import { PrivacyPage } from "~/features/legal/pages/privacy-page";
import { pageTitle } from "~/lib/page-title";

// The OAuth consent screen links to this signed-out page.
export const Route = createFileRoute("/privacy")({
  head: () => ({ meta: [{ title: pageTitle("Privacy") }] }),
  component: PrivacyWithCalendar,
});

function PrivacyWithCalendar() {
  return (
    <div className="[&_article]:pb-0">
      <PrivacyPage />
      <section
        aria-labelledby="privacy-google-calendar"
        className="mx-auto max-w-prose space-y-3 px-4 pt-5 pb-10 text-sm leading-relaxed"
      >
        <h2 id="privacy-google-calendar" className="text-lg font-semibold">
          Google Calendar access
        </h2>
        <p>
          Cubby uses <code>gmail.readonly</code> for the Gmail order and receipt
          import described above. Members can separately grant the optional
          <code> calendar.readonly</code> permission to import Google Calendar
          events.
        </p>
        <p>
          Cubby reads the list of available calendars and imports event details
          for calendars the member enables, including titles, dates and times,
          recurrence, locations, and links to Google Calendar. Cubby stores
          imported calendar data in the household database, displays it on the
          household calendar, and makes it available to authorized MCP clients.
          Cubby never writes this data back to Google Calendar.
        </p>
        <p>
          Cubby stores calendar access and refresh tokens encrypted. The Google
          Limited Use and deletion terms described above also apply to imported
          calendar data.
        </p>
      </section>
    </div>
  );
}
