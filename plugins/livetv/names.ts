import type { I18n, TextValue } from "@vestra-player/sdk";

/** iptv-org's codes that are not ISO 3166's. */
const COUNTRY_CODES: Record<string, string> = { UK: "GB" };

/** Country names in the player's language. */
export function countryNames(locale: string): (code: string) => string {
  const names = new Intl.DisplayNames([locale, "en"], { type: "region", fallback: "code" });
  const known = new Map<string, string>([["", ""]]);
  return (code) => {
    let name = known.get(code);
    if (name === undefined) {
      try {
        name = names.of(COUNTRY_CODES[code] ?? code) ?? code;
      } catch {
        name = code; // not a region code
      }
      known.set(code, name);
    }
    return name;
  };
}

/** iptv-org's categories in the player's language; one it adds later is shown by its id. */
export function categoryNames({ text }: I18n): (id: string) => TextValue {
  const names: Record<string, TextValue> = {
    // TRANSLATORS: the categories of TV channels in the category filter.
    animation: text("Animation"),
    // TRANSLATORS: a category of TV channels: cars and motorcycles.
    auto: text("Cars"),
    business: text("Business"),
    // TRANSLATORS: a category of TV channels: old films and series.
    classic: text("Classics"),
    comedy: text("Comedy"),
    cooking: text("Cooking"),
    culture: text("Culture"),
    documentary: text("Documentaries"),
    education: text("Education"),
    entertainment: text("Entertainment"),
    family: text("Family"),
    // TRANSLATORS: a category of TV channels: a bit of everything.
    general: text("General"),
    interactive: text("Interactive"),
    kids: text("Children"),
    // TRANSLATORS: a category of TV channels: sessions of a parliament.
    legislative: text("Parliament"),
    lifestyle: text("Lifestyle"),
    movies: text("Movies"),
    music: text("Music"),
    news: text("News"),
    outdoor: text("Outdoors"),
    // TRANSLATORS: a category of TV channels: made by citizens or a community.
    public: text("Community"),
    // TRANSLATORS: a category of TV channels: calm pictures and music.
    relax: text("Relaxation"),
    religious: text("Religion"),
    science: text("Science"),
    series: text("Series"),
    shop: text("Shopping"),
    sports: text("Sports"),
    travel: text("Travel"),
    weather: text("Weather"),
    // TRANSLATORS: a category of TV channels: for women.
    woman: text("Women"),
  };
  return (id) => names[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}
