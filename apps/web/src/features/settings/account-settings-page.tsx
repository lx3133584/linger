import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router";

import { Skeleton } from "@/components/ui/skeleton";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { AccountProfileHero } from "./account-profile-hero";
import { accountProfileQueryOptions } from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { ApiKeysSettings } from "./api-keys-settings";
import { LanguageSettings } from "./language-settings";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

/** Settings › General: the user card (profile + account ID), API keys and language. */
export function AccountSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading title={t(settingsMessages.general)} />

      {accountQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(accountSettingsMessages.loadingAccountProfile)}
          className="rounded-2xl border border-border/60 bg-card p-6 shadow-xs"
          role="status"
        >
          <span className="sr-only">
            {t(accountSettingsMessages.loadingAccountProfileStatus)}
          </span>
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-5 h-40 w-full" />
        </div>
      ) : accountQuery.error ? (
        <p
          className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-sm text-app-danger"
          role="alert"
        >
          {accountQuery.error.message}
        </p>
      ) : (
        <AccountProfileHero
          account={accountQuery.data}
          client={client}
          tenantId={tenantId}
        />
      )}

      <ApiKeysSettings />

      <LanguageSettings />
    </div>
  );
}
