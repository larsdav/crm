/**
 * Company directory: cleaning rules shared by the loader script, the Worker and
 * the browser. Self-contained (no imports) so `node` can run the loader directly.
 *
 * Policy: companies only. No people, and email only when it's a shared inbox
 * (info@, sales@ ...), never a named person's address.
 */

/** Places that aren't organisations you'd sell to: natural features, monuments, infrastructure. */
export const EXCLUDED_CATEGORIES = new Set([
  "lake", "park", "historic_site", "river", "recreational_trail_or_path", "skate_park", "beach", "bridge", "dog_park",
  "playground", "monument", "nature_reserve", "geographic_entities", "mountain", "sculpture_statue", "public_plaza",
  "waterfall", "forest", "national_park", "public_fountain", "parking_lot", "parking", "atm", "public_restroom",
  "rest_stop", "land_feature", "memorial_site", "street_art", "island", "pier", "canal", "lighthouse", "castle",
  "ev_charging_station", "building", "park_and_ride", "cemetery", "sport_court", "sport_field", "swimming_pool", "garden",
]);

/** Hosts that are profiles on someone else's site, not the company's own domain. */
const NOT_A_COMPANY_DOMAIN = [
  "facebook.com", "fb.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "yelp.com", "google.com", "goo.gl",
  "g.page", "youtube.com", "tiktok.com", "pinterest.com", "tripadvisor.com", "nextdoor.com", "linktr.ee", "business.site",
  "wixsite.com", "godaddysites.com", "square.site", "squarespace.com", "weebly.com", "wordpress.com", "blogspot.com",
  "yellowpages.com", "bbb.org", "mapquest.com",
  // Booking, marketplace and listing platforms: many unrelated businesses share them.
  "eventbrite.com", "vagaro.com", "etsy.com", "vrbo.com", "airbnb.com", "homesnap.com", "bit.ly", "wikipedia.org",
  "opentable.com", "doordash.com", "grubhub.com", "ubereats.com", "toasttab.com", "mindbodyonline.com", "booksy.com",
  "zocdoc.com", "healthgrades.com", "schedulicity.com", "zillow.com", "realtor.com", "angi.com", "thumbtack.com",
];
/** More listings than this on one domain means it's shared (agents, franchises, chains), not one company's. */
export const SHARED_DOMAIN_THRESHOLD = 3;
const isProfileHost = (host: string) => NOT_A_COMPANY_DOMAIN.some((d) => host === d || host.endsWith(`.${d}`));

export const ROLE_EMAIL =
  /^(info|hello|hi|contact|contactus|sales|support|help|team|office|enquiries|inquiries|admin|press|media|partners|billing|service|customerservice|orders|reservations|events|booking|bookings|appointments|frontdesk|reception|mail|general|accounts|marketing|careers|jobs|hr)@/i;

/** "https://www.Acme.com/about" -> "acme.com"; profile pages and junk -> null. */
export function domainFromWebsite(website: string | null | undefined): string | null {
  if (!website) return null;
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\d?\./, "");
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || isProfileHost(host)) return null;
  return host;
}

/** Only shared inboxes survive; a person's address (jane@, j.smith@gmail.com) is dropped. */
export function sharedInbox(email: string | null | undefined): string | null {
  const e = (email ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e) && ROLE_EMAIL.test(e) ? e : null;
}

/** Filter key for a city: case, punctuation and "St"/"Saint" differences collapse. */
export function cityKey(city: string | null | undefined): string | null {
  const c = (city ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!c) return null;
  return c.replace(/^(st|ste) /, (m) => (m === "ste " ? "sainte " : "saint ")).replace(/^mt /, "mount ").replace(/^ft /, "fort ");
}

/** "US-MN" / "mn" -> "MN". */
export function stateCode(state: string | null | undefined): string | null {
  const s = (state ?? "").trim().toUpperCase().replace(/^US-/, "");
  return /^[A-Z]{2}$/.test(s) ? s : null;
}

/** "dental_clinic" -> "Dental clinic", "b2b_service" -> "B2B service". */
export function categoryLabel(key: string | null | undefined): string {
  if (!key) return "Other";
  const s = key.replace(/_/g, " ").replace(/\bb2b\b/g, "B2B").replace(/\bev\b/g, "EV").replace(/\batm\b/g, "ATM");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "+16125550100" -> "(612) 555-0100"; anything else is shown as stored. */
export function formatPhone(p: string | null | undefined): string {
  if (!p) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p.replace(/[^\d+]/g, ""));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p;
}

export interface OvertureRow {
  id: string;
  name: string;
  category?: string;
  website?: string;
  phone?: string;
  email?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  lat?: string;
  lon?: string;
  confidence?: string;
  low_confidence?: string;
  operating_status?: string;
  source?: string;
  source_license?: string;
  inclusion_reason?: string;
  overture_release?: string;
}

export interface Place {
  id: string;
  name: string;
  category: string | null;
  website: string | null;
  domain: string | null;
  phone: string | null;
  email: string | null;
  street: string | null;
  city: string | null;
  city_key: string | null;
  state: string | null;
  postal_code: string | null;
  lat: number | null;
  lon: number | null;
  confidence: number | null;
  low_confidence: number;
  domain_shared: number;
  source: string;
  license: string;
  release: string;
}

const LICENSES = new Set(["CDLA-Permissive-2.0", "Apache-2.0", "CC0-1.0"]);

/**
 * Clean one row of an Overture places extract. Returns null (with a reason)
 * for rows that don't belong in a company directory.
 */
export function normalizePlace(r: OvertureRow, defaultState?: string): { place: Place } | { skip: string } {
  const name = (r.name ?? "").trim();
  if (!r.id || !name) return { skip: "no name" };
  const status = (r.operating_status ?? "").trim().toLowerCase();
  if (status === "permanently_closed") return { skip: "closed" };
  const category = (r.category ?? "").trim() || null;
  if (category && EXCLUDED_CATEGORIES.has(category)) return { skip: "not a business" };
  const license = (r.source_license ?? "").trim();
  if (!LICENSES.has(license)) return { skip: "unknown license" };
  const website = (r.website ?? "").trim();
  const domain = domainFromWebsite(website);
  const num = (v: string | undefined) => (v && Number.isFinite(Number(v)) ? Number(v) : null);
  const city = (r.city ?? "").trim() || null;
  const state = stateCode(r.state) ?? (r.inclusion_reason === "in_state_boundary" && defaultState ? defaultState : null);
  const phone = (r.phone ?? "").replace(/[^\d+]/g, "");
  return {
    place: {
      id: r.id.trim(),
      name: name.slice(0, 200),
      category,
      // Keep the link only when it's the company's own site.
      website: domain ? website.slice(0, 500) : null,
      domain,
      phone: /^\+?\d{7,15}$/.test(phone) ? phone : null,
      email: sharedInbox(r.email),
      street: (r.street ?? "").trim().slice(0, 200) || null,
      city: city?.slice(0, 100) ?? null,
      city_key: cityKey(city),
      state,
      postal_code: (r.zip ?? "").trim().slice(0, 10) || null,
      lat: num(r.lat),
      lon: num(r.lon),
      confidence: num(r.confidence),
      low_confidence: /^true$/i.test(r.low_confidence ?? "") ? 1 : 0,
      domain_shared: 0, // set by the loader once it has seen every row
      source: (r.source ?? "").trim() || "unknown",
      license,
      release: (r.overture_release ?? "").trim().replace(/\.0$/, "") || "unknown",
    },
  };
}

export const DIRECTORY_ATTRIBUTION =
  "Business listings from Overture Maps Foundation open data (CDLA-Permissive-2.0; Foursquare-sourced listings Apache-2.0; AllThePlaces CC0-1.0).";
