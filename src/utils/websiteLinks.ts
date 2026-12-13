import { currentLanguage, type Language } from "../i18n";

/// Every page of the website the app opens, in the app's own language.
/// The website's root picks a language from the browser instead, so the app
/// never links there. Shipped versions keep these addresses: the website must
/// not move or rename them (felixheck.de/cronostream/… redirects here).
const SITE = "https://cronostream.app";

const PATHS = {
  download: { de: "/de/#download", en: "/en/#download", es: "/es/#download" },
  whatsNew: { de: "/de/neuigkeiten/", en: "/en/whats-new/", es: "/es/novedades/" },
  donate: { de: "/de/spenden/", en: "/en/donate/", es: "/es/donar/" },
  helpVideos: { de: "/de/hilfe/#videos", en: "/en/help/#videos", es: "/es/ayuda/#videos" },
} satisfies Record<string, Record<Language, string>>;

export type WebsitePage = keyof typeof PATHS;

export function websiteUrl(page: WebsitePage): string {
  return SITE + PATHS[page][currentLanguage()];
}
