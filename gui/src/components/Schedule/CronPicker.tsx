import {
  CRON_PRESETS,
  describeCron,
  isValidCron,
  nextCronRun,
} from "@continuedev/shared/scheduler/cron";

/**
 * Cron preset picker + custom 5-field expression input.
 * Design adapted from aaif-goose/goose schedule GUI (Apache-2.0):
 * https://github.com/aaif-goose/goose/tree/main/ui/desktop/src/components/schedule
 * Reimplemented in Continue's component style; no goose code copied.
 */
export function CronPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (cron: string) => void;
}) {
  const valid = isValidCron(value);
  const next = valid ? nextCronRun(value) : null;
  const presetValue = CRON_PRESETS.some((p) => p.cron === value) ? value : "";
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-description">Schedule</label>
      <select
        className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-sm"
        value={presetValue}
        onChange={(e) => {
          if (e.target.value) {
            onChange(e.target.value);
          }
        }}
      >
        {CRON_PRESETS.map((preset) => (
          <option key={preset.label} value={preset.cron}>
            {preset.label}
          </option>
        ))}
      </select>
      <input
        className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 font-mono text-sm"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="* * * * *  (minute hour day month weekday)"
        aria-label="Cron expression"
      />
      <div className="text-xs text-description">
        {valid
          ? `${describeCron(value)}${next ? ` — next run ${next.toLocaleString()}` : " — never fires"}`
          : "Invalid cron expression (5 fields: minute hour day-of-month month day-of-week)"}
      </div>
    </div>
  );
}
