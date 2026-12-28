import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

export interface Preferences {
  preferredTheme: "light" | "dark" | "system";
  timezone: string;
  stacktraceOrder: number;
  clock24Hours: boolean | null;
}

const defaults: Preferences = { preferredTheme: "system", timezone: "", stacktraceOrder: -1, clock24Hours: null };
const Settings = createContext(defaults);

export function PreferencesProvider({ value = defaults, children }: { value?: Preferences; children: ReactNode }) {
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = value.preferredTheme;
  }, [value]);
  // A browser may ship an older IANA database than the server.
  if (value.timezone) {
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: value.timezone });
    } catch {
      value = { ...value, timezone: "UTC" };
    }
  }
  return <Settings.Provider value={value}>{children}</Settings.Provider>;
}

export function usePreferences() {
  const settings = useContext(Settings);
  const { timezone, clock24Hours } = settings;
  function format(value: string | number | Date, style: "time" | "dateTime" | "day" | "hour" = "dateTime") {
    const date = new Date(value);
    if ((style === "day" || style === "hour") && !timezone && clock24Hours === null) {
      return date.toISOString().slice(0, style === "day" ? 10 : 16).replace("T", " ") + " UTC";
    }
    const options: Intl.DateTimeFormatOptions = {
      timeZone: timezone || undefined,
      hourCycle: clock24Hours === null ? undefined : clock24Hours ? "h23" : "h12",
    };
    if (style === "time") return date.toLocaleTimeString(undefined, options);
    return date.toLocaleString(undefined, options);
  }
  return { ...settings, format };
}

export function ExactTime({ at }: { at: string }) {
  const { format } = usePreferences();
  return <time dateTime={at}>{format(at)}</time>;
}
