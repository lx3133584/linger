import { type ReactNode, useId } from "react";

// Shared building blocks so every block on Settings → Voice reads the same:
// a plain heading over white cards whose rows put a label left of its control.

export function SettingsSection({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="space-y-2.5">
      <h2 className="px-1 text-sm font-medium text-foreground" id={headingId}>
        {title}
      </h2>
      {children}
    </section>
  );
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-border/50 rounded-2xl bg-card shadow-sm">
      {children}
    </div>
  );
}

export function SettingRow({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <p className="min-w-0 flex-1 text-sm font-medium text-foreground">
        {label}
      </p>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}
