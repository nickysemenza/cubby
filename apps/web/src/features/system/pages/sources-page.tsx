import { getRouteApi } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { MailCoveragePage } from "~/features/email/mail-coverage";
import { SourcesObservability } from "~/features/system/sources/sources-observability";

const route = getRouteApi("/_authenticated/system/sources");

export function SourcesPage() {
  const navigate = route.useNavigate();
  const { vendor, mailbox, account, view } = route.useSearch();
  return (
    <Page variant="list" title="Sources" layout="full">
      <SourcesObservability
        mailCoverage={
          <MailCoveragePage
            vendorId={vendor}
            mailboxId={mailbox}
            accountId={account}
            view={view}
            onViewChange={(next) =>
              void navigate({
                search: (previous) => ({ ...previous, view: next }),
                replace: true,
              })
            }
          />
        }
      />
    </Page>
  );
}
