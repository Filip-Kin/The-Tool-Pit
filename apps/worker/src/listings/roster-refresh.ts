/**
 * Keep each off-season event's registered team count current.
 *
 * This was scripts/sync-event-rosters.ts, run by hand, which meant the count
 * was as fresh as the last time somebody remembered. It is the one number on
 * these listings that genuinely moves week to week, and a stale one is worse
 * than none: a team looking at "12 registered" on an event that filled up a
 * month ago plans around a place that is not there.
 *
 * TWO SOURCES, ONE RULE FOR PROMOTING THE COUNT. TBA is structured and
 * authoritative and writes its count immediately. An event's own team-list page
 * is scraped by a model-authored, self-proving parser (see team-list-parser.ts)
 * and USED to land as a pending snapshot a moderator had to approve by hand. It
 * no longer does: a scrape that reads cleanly and passes the suspect guard is
 * auto-approved and writes the public count too, exactly the way TBA does. Only
 * a scrape that looks wrong (leaked slot indices, an emptied roster, more than
 * half the teams gone, or a parser that will not run) is held: the bad run is
 * stored 'rejected', the last good count is kept, and a person is left to look.
 * There is an agent working the team-list script, so a clean parse is treated
 * as right rather than parked for a rubber-stamp.
 *
 * MACHINE-OWNED COLUMNS ONLY, and the split is written down in
 * MACHINE_OWNED_EVENT_KEYS. This job may write registeredTeamCount and
 * teamCountUpdatedAt and nothing else on the listing. Everything an organiser
 * can type is theirs: they moved the event to a different gym and TBA has not
 * heard yet, so TBA is the one that is wrong. registeredTeamCount is
 * machine-owned, so neither path needs a human-edited guard to write it.
 *
 * The TBA path is deterministic. The site path calls the model only to WRITE a
 * parser, once per event or when the page moves; the scheduled scrape after
 * that runs the stored parser with no model call.
 *
 * A THIRD MODE THIS JOB LEAVES ALONE. An owner can turn off scraping and type
 * their team list into the listing form instead (teamListMode 'manual'). That
 * roster is a trusted human entry the form publishes directly as an approved
 * snapshot, so this job SKIPS a manual listing entirely: it is never scraped and
 * its TBA key, if any, is never read over the top of what the owner typed.
 */
import { createHash } from 'node:crypto'
import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { latestRosterForDay } from '@the-tool-pit/db/roster-days'
import { getDb, eventListings, eventListingCandidates, eventRosterSnapshots, isHumanEdited, getTeamNames, type RosterTeam } from '@the-tool-pit/db'
import { delay } from '../connectors/base.js'
import { TbaEventsConnector, type TbaEventUpsert } from '../connectors/tba-events.js'
import {
  generateTeamListParser,
  notifyTeamListUnreadable,
  runTeamListParser,
  slotIndicesLeaked,
  appendedRobot,
  type ParserRunResult,
} from './team-list-parser.js'
import { processEventStatusWatch } from './event-status-watch.js'
import { isChiefDelphiThread, readChiefDelphiRoster } from './chief-delphi-roster.js'

const TBA_BASE = 'https://www.thebluealliance.com/api/v3'

export interface RosterRefreshPayload {
  /** Refresh one listing rather than every listing with a TBA key. */
  listingId?: string
  /**
   * Run the TBA re-check pass instead of a roster refresh: find a TBA key for
   * published listings that have none yet. Its own scheduled job in queues.ts.
   */
  recheckTba?: boolean
  /**
   * Run the weekly cancellation / postponement watch instead of a roster
   * refresh: re-read each upcoming published event's own site for a notice
   * that it was called off, then re-read each one the way intake does and
   * apply every proven change. Its own weekly job in queues.ts. See
   * event-status-watch.ts and event-refresh.ts.
   */
  eventStatusWatch?: boolean
}

/** TBA event_type ints kept as off-season. 99 = OFFSEASON, 100 = PRESEASON. */
const OFFSEASON_EVENT_TYPES = new Set([99, 100])

/**
 * Where a listing's roster should be read from THIS run.
 *
 * THE ORGANISER'S LIST FIRST. TBA's team list is read only when the event's own
 * site has none (Filip, 2026-12-14: "the organizer's website usually has better
 * data"). The organiser's page is often live weeks before TBA codes the event,
 * and it carries the B teams and late swaps TBA misses.
 *
 *   - Both sources, event not over         -> the WEBSITE.
 *   - Both sources, event over             -> NOTHING when a site roster was
 *     ever read (its last count stands, as for website-only below), TBA when
 *     the site never gave one.
 *   - One source only                      -> that source.
 *   - The site page is down, or no parser can read a list off it and no site
 *     roster was ever read -> TBA for that run (in the job below).
 *   - Website only, event over             -> NOTHING. The roster that turned up
 *     is the last count read; an organiser clears or reworks the page after the
 *     event, and reading that as a broken parser posted a false alert (Blue
 *     Streaks Blitz, four days after it ended). "Over" is the day after
 *     endDate, else after startDate.
 *   - Event cancelled                      -> NOTHING, from either source.
 *
 * `today` is an ISO date (YYYY-MM-DD); startDate is the same shape, so a string
 * compare is a date compare.
 */
export function chooseRosterSource(
  listing: {
    tbaKey?: string | null
    teamListUrl?: string | null
    startDate?: string | null
    endDate?: string | null
    eventStatus?: string | null
    /** A roster was read off the event's own site at some point. */
    hasSiteRoster?: boolean
  },
  today: string,
): 'tba' | 'site' | null {
  if (listing.eventStatus === 'cancelled') return null
  const hasTba = Boolean(listing.tbaKey)
  const hasUrl = Boolean(listing.teamListUrl)
  if (!hasTba && !hasUrl) return null
  if (hasTba && !hasUrl) return 'tba'
  if (hasUrl && !hasTba) return eventIsOver(listing, today) ? null : 'site'
  // Both exist: the website, and TBA only when the site never had a list.
  if (!eventIsOver(listing, today)) return 'site'
  return listing.hasSiteRoster ? null : 'tba'
}

/** The stored parser could not run because the page never loaded in the browser. */
export function pageDidNotLoad(run: ParserRunResult | null | undefined): boolean {
  return Boolean(run && !run.ok && /did not load|timeout/i.test(run.error ?? ''))
}

/**
 * The event's own team-list page cannot be loaded at all: the name does not
 * resolve, nothing answers, or the server says the page is gone or broken.
 * CMRC (2026-10-04): jumpstartrobotics.org went on registrar hold, every read
 * failed with ERR_NAME_NOT_RESOLVED, and the parser was blamed with a "Team
 * list unreadable" alert while TBA had the same 14 teams all along.
 *
 * 403 and 429 are NOT down: a bot check or a rate limit still serves the page
 * to the rendering browser, so the site read goes ahead as normal.
 */
export function pageIsDown(probe: { status: number } | { error: string }): boolean {
  if ('error' in probe) return true
  return probe.status === 404 || probe.status === 410 || probe.status >= 500
}

async function probePage(url: string): Promise<{ status: number } | { error: string }> {
  try {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20_000) })
    await res.body?.cancel().catch(() => {})
    return { status: res.status }
  } catch (err) {
    return { error: String(err).split('\n')[0] }
  }
}

/** The event's last day (endDate, else startDate) is before `today`. No date: not over. */
export function eventIsOver(listing: { startDate?: string | null; endDate?: string | null }, today: string): boolean {
  const last = listing.endDate || listing.startDate
  return Boolean(last) && today > (last as string)
}

export interface RosterRefreshStats {
  considered: number
  changed: number
  unchanged: number
  /** Coded in TBA but with no roster published yet. Their count is left alone. */
  empty: number
  failed: number
  /** Rosters read off an event's own team-list page rather than from TBA. */
  fromSite: number
}

/**
 * Team numbers on an event's own team list page.
 *
 * TBA holds a roster once an event is CODED there, and plenty of off-season
 * events never are: they publish a team list on their own site and nowhere
 * else. That page is the only machine-readable record of who is coming.
 *
 * DELIBERATELY CAUTIOUS. Any page has numbers on it, so a handful of matches
 * proves nothing: a page has to yield at least eight distinct plausible team
 * numbers before this believes it is looking at a team list at all. A four
 * digit number that is the event's own season is dropped, because "2026"
 * appears on every one of these pages as a year far more often than as team
 * 2026, and being wrong in that direction costs a real team its place in the
 * list rather than adding a phantom.
 */
export function teamNumbersOnPage(text: string, seasonYear?: number | null): number[] {
  const found = new Set<number>()
  for (const match of text.matchAll(/\b(\d{1,5})\b/g)) {
    const n = Number(match[1])
    if (!Number.isInteger(n) || n < 1 || n > 99_999) continue
    if (seasonYear && n === seasonYear) continue
    // Nothing in FRC is numbered above about 10,000 yet, and a five digit
    // number on a web page is far more likely a postcode or an ID.
    if (n > 12_000) continue
    found.add(n)
  }
  return found.size >= 8 ? [...found].sort((a, b) => a - b) : []
}

async function fetchRoster(
  tbaKey: string,
  apiKey: string,
): Promise<{ teams: RosterTeam[]; httpStatus: number }> {
  const res = await fetch(`${TBA_BASE}/event/${tbaKey}/teams/simple`, {
    headers: { 'X-TBA-Auth-Key': apiKey },
  })
  if (!res.ok) return { teams: [], httpStatus: res.status }
  const raw = (await res.json()) as Array<{ team_number: number; nickname: string | null }>
  const teams = raw
    .map((t) => ({ number: t.team_number, name: t.nickname ?? undefined }))
    .filter((t) => Number.isInteger(t.number))
    .sort((a, b) => a.number - b.number)
  return { teams, httpStatus: res.status }
}

/** Hash of the team numbers alone, so a nickname edit is not a roster change. */
function hashTeams(teams: RosterTeam[]): string {
  return createHash('sha256').update(teams.map((t) => t.number).join(',')).digest('hex')
}

/**
 * Whether a stored parser's fresh output reads as garbage rather than a roster.
 *
 * A stored parser breaks silently when the event redesigns its site, and the
 * tell the owner named is the roster turning to nonsense: [503, 247, 8728, 226]
 * becoming [1, 2, 3, 4]. Three signals catch that deterministically.
 *
 *  (a) The numbers are a slot or row column (1, 2, 3, ...), not team numbers.
 *  (b) The parser returned nothing while the last known roster was not empty.
 *  (c) Most of the previously listed teams are gone at once.
 *
 * A roster GROWS as registration fills, so a list that keeps every old team and
 * adds more is healthy however large it got: a superset is never suspect. The
 * bad case is the other direction, old teams vanishing, which is what a broken
 * selector or a leaked slot column looks like.
 */
/** Days a stored parser is trusted before it is rewritten and proven again. */
export const PARSER_REPROOF_DAYS = 3

export function parserIsStale(updatedAt: Date | null | undefined, now = new Date()): boolean {
  if (!updatedAt) return true
  return now.getTime() - updatedAt.getTime() > PARSER_REPROOF_DAYS * 86_400_000
}

/** Record the newly written parser and the URL it was written against. */
async function storeParser(
  db: ReturnType<typeof getDb>,
  listingId: string,
  script: string,
  url: string,
): Promise<void> {
  await db
    .update(eventListings)
    .set({
      teamListParser: script,
      teamListParserSourceUrl: url,
      teamListParserUpdatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(eventListings.id, listingId))
}

export function suspectRosterChange(
  previous: RosterTeam[],
  next: RosterTeam[],
): { suspect: boolean; reason: string | null } {
  const leak = slotIndicesLeaked(next)
  if (leak) return { suspect: true, reason: `the result is slot indices (${leak}), not team numbers` }
  if (previous.length > 0 && next.length === 0)
    return { suspect: true, reason: 'the parser returned nothing but the last roster was not empty' }
  if (previous.length === 0) return { suspect: false, reason: null }

  const prevNums = new Set(previous.map((t) => t.number))
  const nextNums = new Set(next.map((t) => t.number))
  let stillPresent = 0
  for (const n of prevNums) if (nextNums.has(n)) stillPresent++
  // Every old team still there: a healthy roster, grown or unchanged.
  if (stillPresent === prevNums.size) return { suspect: false, reason: null }
  // A few teams leaving between refreshes is NORMAL churn (a team drops out, the
  // organiser trims the list), not a broken parser. Tracking that change is the
  // whole point; do not regenerate over it. A swing of a handful of teams is fine.
  const lost = prevNums.size - stillPresent
  if (lost <= 3) return { suspect: false, reason: null }
  // A wholesale collapse (most of the roster gone at once, e.g. 15 down to 3) is
  // the garbage case: the parser broke or the page changed shape. Regenerate.
  if (stillPresent * 2 < prevNums.size)
    return { suspect: true, reason: `only ${stillPresent} of ${prevNums.size} previously listed teams remain` }
  return { suspect: false, reason: null }
}

export interface ScrapedRosterDecision {
  /** The snapshot status to store for this scrape. */
  status: 'approved' | 'rejected'
  /** Whether this run may write the public registeredTeamCount. */
  writeCount: boolean
  /** Why it was held, for the log and the stored snapshot. Null when approved. */
  reason: string | null
}

/**
 * The auto-approve rule for a site-scraped roster, in ONE place so it is
 * testable and the loop below cannot drift from it.
 *
 * A roster that passes the suspect guard is trusted the same way a TBA snapshot
 * is: stored 'approved', and its count written to the public listing. A roster
 * the guard flags (leaked slot indices, an emptied roster, or more than half the
 * previously-listed teams gone without being a superset) is held: stored
 * 'rejected', the last good count kept, nothing public. This is the whole of
 * "clean updates the count automatically; only a suspicious change waits for a
 * person".
 */
/**
 * Drop stray numbers a generated parser picks out of prose (a count like "8 host
 * teams", a date, a price) while keeping every real team. A number is kept when
 * TBA knows it, OR when it is >= 9000: that band is where the genuinely new teams
 * live that TBA has not indexed yet — a pre-rookie 10xxx entered for its first
 * event, or a 9970-9999 placeholder we assign a name-only team. Prose junk is
 * almost always LOW (counts, slot indices, small years), and a real low team is
 * always in the cache, so the low-and-unknown numbers are the ones to drop. If
 * the cache is empty (never synced), the roster is returned unchanged.
 */
async function filterToKnownTeams(teams: RosterTeam[]): Promise<RosterTeam[]> {
  if (teams.length === 0) return teams
  const numbers = [...new Set(teams.map((t) => t.number))]
  const known = await getTeamNames(numbers)
  if (known.size === 0) return teams
  return foldAppendedRobots(teams, (n) => known.has(n)).filter((t) => known.has(t.number) || t.number >= 9000)
}

/**
 * The 10,000-20,000 half of appendedRobot: a number in that band can be a real
 * new team, so it is only read as "first robot + ordinal" (10382 as 1038C)
 * when TBA does not know it, the first robot is on the list, and it is not a
 * 9970-9999 placeholder. Above 20,000 normaliseTeams already folded it.
 */
export function foldAppendedRobots(teams: RosterTeam[], isKnown: (n: number) => boolean): RosterTeam[] {
  const firstRobots = new Set(teams.filter((t) => !t.robot).map((t) => t.number))
  const taken = new Set(teams.map((t) => `${t.number}:${t.robot ?? ''}`))
  return teams.map((t) => {
    if (t.robot || t.number < 10_000 || isKnown(t.number)) return t
    const glued = appendedRobot(t.number, firstRobots)
    if (!glued || taken.has(`${glued.number}:${glued.robot}`)) return t
    return { ...t, number: glued.number, robot: glued.robot }
  })
}

export function decideScrapedRoster(previous: RosterTeam[], next: RosterTeam[]): ScrapedRosterDecision {
  const suspect = suspectRosterChange(previous, next)
  if (suspect.suspect) return { status: 'rejected', writeCount: false, reason: suspect.reason }
  return { status: 'approved', writeCount: true, reason: null }
}

/**
 * What a re-proof run (or a suspect stored parser's regeneration) settles on.
 *
 * ONE RULE FOR THE "Team list unreadable" ALERT: it goes out only when NO
 * parser gives a sane roster. A fresh parser that reads sanely wins. Failing
 * that, a stored parser that still reads sanely keeps the count going, and no
 * alert: FIRST Chance's stored parser read 12 teams on 2026-09-30 while the
 * re-proof gave up, and the alert it posted was false. Only when both fail is a
 * person needed.
 *
 * `storedRun` is null when the stored parser was not (or not yet) run.
 */
export function reproofOutcome(
  previous: RosterTeam[],
  fresh: RosterTeam[] | null,
  storedRun: ParserRunResult | null,
): { use: 'fresh' | 'stored' | 'none'; alert: boolean } {
  // A fresh parser was just proven against an independent second reading of
  // the page, which is better evidence than the old baseline: FIRST Chance's
  // baseline held the year "2025" as a team, so a correct 23-team read looked
  // like "most old teams gone" and the stale stored parser's 37 (slot numbers,
  // a street name) won instead. Only a slot-index leak disqualifies it.
  if (fresh && fresh.length > 0 && !slotIndicesLeaked(fresh)) return { use: 'fresh', alert: false }
  if (storedRun?.ok && !suspectRosterChange(previous, storedRun.teams).suspect) return { use: 'stored', alert: false }
  return { use: 'none', alert: true }
}

export async function processRosterRefreshJob(
  payload: RosterRefreshPayload = {},
): Promise<RosterRefreshStats> {
  const stats: RosterRefreshStats = { considered: 0, changed: 0, unchanged: 0, empty: 0, failed: 0, fromSite: 0 }

  // The weekly cancellation watch shares this queue and worker; it needs no
  // TBA key, so it runs before that check.
  if (payload.eventStatusWatch) {
    const r = await processEventStatusWatch()
    stats.considered = r.considered
    stats.changed = r.cancelled + r.postponed + r.refreshUpdated
    stats.failed = r.failed + r.refreshFailed
    return stats
  }

  const apiKey = process.env.TBA_API_KEY
  if (!apiKey) {
    console.warn('[roster-refresh] TBA_API_KEY not set, nothing to do')
    return stats
  }

  const db = getDb()

  // The daily TBA re-check pass is its own job on this same queue: find a key
  // for listings that have none, so a later run can read their roster.
  if (payload.recheckTba) {
    const r = await processTbaRecheck(db)
    stats.considered = r.considered
    stats.changed = r.matched
    stats.failed = r.failed
    console.log(
      `[roster-refresh] TBA re-check: ${r.considered} keyless listings, ${r.matched} newly keyed, ${r.failed} failed`,
    )
    return stats
  }

  const listings = await db
    .select({
      id: eventListings.id,
      name: eventListings.name,
      tbaKey: eventListings.tbaKey,
      tbaKeyDay2: eventListings.tbaKeyDay2,
      parallelDivisions: eventListings.parallelDivisions,
      endDate: eventListings.endDate,
      eventStatus: eventListings.eventStatus,
      teamListUrl: eventListings.teamListUrl,
      teamListMode: eventListings.teamListMode,
      startDate: eventListings.startDate,
      seasonYear: eventListings.seasonYear,
      teamListParser: eventListings.teamListParser,
      teamListParserUpdatedAt: eventListings.teamListParserUpdatedAt,
      teamListParserSourceUrl: eventListings.teamListParserSourceUrl,
    })
    .from(eventListings)

  // Pending listings included on purpose, so a moderator sees the count before
  // deciding whether to publish. A listing whose owner entered the team list by
  // hand (teamListMode 'manual') is SKIPPED here: its roster is a trusted human
  // entry the owner form already published as an approved snapshot, and neither
  // a scrape nor a TBA read may overwrite it.
  const wanted = listings.filter(
    (l) =>
      // Manual is skipped, with ONE exception: a 2x1-day event whose owner
      // typed both days by hand. Once a day's own TBA event has run, TBA holds
      // who actually competed that day and is authoritative for it, while the
      // day that has not run yet keeps the owner's list. The per-day gate is in
      // the unit builder below; a non-parallel manual listing is still skipped.
      (l.teamListMode !== 'manual' || (l.parallelDivisions && (l.tbaKey || l.tbaKeyDay2))) &&
      (l.tbaKey || l.teamListUrl || l.tbaKeyDay2) &&
      // A cancelled event has no roster to keep current. Its last count stays.
      l.eventStatus !== 'cancelled' &&
      (!payload.listingId || l.id === payload.listingId),
  )
  // Source per listing: the organiser's own list first, TBA only when the site
  // has none. See chooseRosterSource. A site roster counts once a non-empty,
  // non-rejected snapshot was read from anywhere other than TBA.
  const today = new Date().toISOString().slice(0, 10)
  const siteRead = await db
    .selectDistinct({ id: eventRosterSnapshots.eventListingId })
    .from(eventRosterSnapshots)
    .where(
      and(
        sql`${eventRosterSnapshots.status} <> 'rejected'`,
        sql`${eventRosterSnapshots.teamCount} > 0`,
        sql`${eventRosterSnapshots.sourceUrl} not like ${`${TBA_BASE}%`}`,
      ),
    )
  const siteRosterIds = new Set(siteRead.map((r) => r.id))
  for (const l of wanted) Object.assign(l, { hasSiteRoster: siteRosterIds.has(l.id) })
  // A listing with only a day-2 TBA key (day 1 not coded yet) still reads TBA.
  const withKey = wanted.filter(
    (l) => chooseRosterSource(l, today) === 'tba' || (!l.tbaKey && !l.teamListUrl && l.tbaKeyDay2),
  )
  const siteOnly = wanted.filter((l) => l.teamListMode !== 'manual' && chooseRosterSource(l, today) === 'site')
  // A site-routed listing whose own page is down reads TBA this run instead,
  // when it has a TBA key, and posts no alert: the roster is still known, and
  // the page is the organiser's to fix. See pageIsDown.
  for (const listing of [...siteOnly]) {
    if (!listing.tbaKey || !listing.teamListUrl) continue
    const probe = await probePage(listing.teamListUrl)
    if (!pageIsDown(probe)) continue
    console.warn(
      `[roster-refresh] ${listing.name}: team list page down (${'error' in probe ? probe.error : `HTTP ${probe.status}`}); reading TBA ${listing.tbaKey}`,
    )
    siteOnly.splice(siteOnly.indexOf(listing), 1)
    withKey.push(listing)
  }
  stats.considered = wanted.length

  // ONE READ PER DAY on a two-1-day-events listing (each day is its own TBA
  // event with its own key); one read per listing otherwise. Snapshots carry the
  // day, the previous-hash check is per day, and the count lands in the day's
  // own column so the card can draw a fill bar per day.
  // One TBA read for a listing, its day(s). Also the fallback when the
  // event's own page does not load at all (WMRI 2026-10-13: a 20s render
  // timeout posted "Team list unreadable" while TBA had the same 32 teams).
  const readTba = async (listing: (typeof withKey)[number]): Promise<void> => {
    // A manual 2x1-day listing reads TBA only for a day that has already
    // started (day 1 = startDate, day 2 = endDate); the unstarted day keeps
    // the owner's snapshot. A non-manual listing reads every day it has a key
    // for, as before.
    const manualGate = listing.teamListMode === 'manual'
    const started = (date: string | null | undefined) => Boolean(date) && today >= (date as string)
    const units: Array<{ day: number | null; tbaKey: string }> = listing.parallelDivisions
      ? [
          ...(listing.tbaKey && (!manualGate || started(listing.startDate)) ? [{ day: 1, tbaKey: listing.tbaKey }] : []),
          ...(listing.tbaKeyDay2 && (!manualGate || started(listing.endDate)) ? [{ day: 2, tbaKey: listing.tbaKeyDay2 }] : []),
        ]
      : [{ day: null, tbaKey: listing.tbaKey as string }]
    for (const unit of units) {
      const { day, tbaKey } = unit
      const tag = day ? `${tbaKey}, day ${day}` : tbaKey
      try {
        const { teams, httpStatus } = await fetchRoster(tbaKey, apiKey)
        const hash = hashTeams(teams)
        const previous = await latestRosterForDay(db, listing.id, day, ['approved', 'pending', 'rejected'])
        const didChange = previous?.contentHash !== hash
        await db.insert(eventRosterSnapshots).values({
          eventListingId: listing.id,
          sourceUrl: `${TBA_BASE}/event/${tbaKey}/teams/simple`,
          httpStatus,
          teamCount: teams.length,
          teams,
          contentHash: hash,
          changed: didChange,
          day,
          // TBA is authoritative, so its snapshots need no human review. A future
          // per-site scrape would land 'pending' instead.
          status: 'approved',
        })
        if (teams.length > 0) {
          await db
            .update(eventListings)
            .set({
              ...(day === 2 ? { registeredTeamCountDay2: teams.length } : { registeredTeamCount: teams.length }),
              teamCountUpdatedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(eventListings.id, listing.id))
        } else {
          // An event TBA has not populated keeps whatever count it had rather
          // than being reset to zero, which would read as "nobody signed up".
          stats.empty++
        }
        if (didChange) {
          stats.changed++
          console.log(`[roster-refresh] ${listing.name} (${tag}): ${teams.length} teams`)
        } else {
          stats.unchanged++
        }
      } catch (err) {
        stats.failed++
        console.error(`[roster-refresh] ${listing.name} (${tag}): ${String(err)}`)
      }
      await delay(250)
    }
  }
  for (const listing of withKey) await readTba(listing)

  // #region the event's own team list
  //
  // For every listing chooseRosterSource routed here: one with no tbaKey at all,
  // and one that has a tbaKey but has not started yet, whose own page is the
  // fresher source until it does.
  //
  // AUTO-APPROVE when the roster reads cleanly. The parser proves itself before
  // it is ever stored, and the suspect guard (decideScrapedRoster over
  // suspectRosterChange: leak / emptied / >half-vanished non-superset) re-checks
  // every scheduled run. A read that passes is trusted the same way a TBA
  // snapshot is: the snapshot lands 'approved' and its count is written straight
  // to the public listing, no moderator in the loop. A moderator can still
  // approve a stray pending snapshot in the admin, but a clean scrape no longer
  // needs one.
  //
  // HELD only when the read looks wrong. If the stored parser leaks slot indices,
  // returns nothing against a known roster, or loses more than half the teams,
  // and a freshly generated parser cannot do better either, the bad run is stored
  // 'rejected', the last good count is kept, and nothing reaches the public card.
  // Discord gets a "Team list unreadable" alert only when no parser gives a
  // sane roster: from generateTeamListParser when there is no stored parser to
  // fall back on, and from reproofOutcome below when there is one. So a clean
  // roster updates the count automatically;
  // only a suspicious change waits for a person.
  //
  // A MODEL-AUTHORED PARSER, not a shared heuristic. Every event's list is
  // shaped differently and no regex reads them all: RiverRage writes the team
  // number then a name, CORI and MARC write a SLOT index, a dash, the team
  // number, with blank slots and "4145 B" second robots. The old
  // teamNumbersOnPage counted every number on the page, so it read slot indices
  // as teams. Instead the model writes one parser per event once, we prove it,
  // and it runs deterministically after that with no model call. See
  // listings/team-list-parser.ts.
  for (const listing of siteOnly) {
    const url = listing.teamListUrl as string
    try {
      // The roster last known to be real: the newest non-empty snapshot that is
      // approved or pending review. A garbage run is stored REJECTED, so it can
      // never become the baseline the suspect guard compares against.
      // On a two-1-day-events listing the team-list page is DAY 1's (day 2's
      // own page, teamListUrlDay2, is stored but not scraped yet: the parser
      // store is one per listing). Baseline and snapshots are per day.
      const siteDay: number | null = listing.parallelDivisions ? 1 : null
      const previousSnap = await latestRosterForDay(db, listing.id, siteDay)
      const previousTeams = (previousSnap?.teams ?? []) as RosterTeam[]

      const hasParser = Boolean(listing.teamListParser)
      // A changed teamListUrl means a changed page. A parser written for the old
      // URL is not trusted on a page it never saw; it is rewritten instead.
      const urlChanged = listing.teamListParserSourceUrl !== url

      let teams: RosterTeam[] | null = null
      let via: string
      // Where this run's roster was read, for the snapshot. A Chief Delphi
      // thread records the exact post, so a person can see which reply it used.
      let sourceUrl = url

      if (isChiefDelphiThread(url)) {
        // A Chief Delphi thread: the organiser posts each new roster as a NEW
        // reply, so a stored DOM parser does not fit. Pick the newest roster post
        // every run and read it (see chief-delphi-roster.ts). No parser is stored.
        const cd = await readChiefDelphiRoster(url, listing.name)
        if (!cd) {
          stats.failed++
          console.warn(`[cd-roster] ${listing.name}: no readable roster post in ${url}`)
          continue
        }
        sourceUrl = cd.postUrl
        const suspect = suspectRosterChange(previousTeams, cd.teams)
        if (suspect.suspect) {
          // Same rule as a suspect site parse: keep the last good count, and
          // store this read REJECTED so it never becomes the next baseline.
          await db.insert(eventRosterSnapshots).values({
            eventListingId: listing.id,
            sourceUrl,
            httpStatus: 200,
            teamCount: cd.teams.length,
            teams: cd.teams,
            contentHash: hashTeams(cd.teams),
            changed: false,
            day: siteDay,
            status: 'rejected',
            error: `suspect roster kept out: ${suspect.reason}`,
          })
          stats.failed++
          console.warn(
            `[cd-roster] ${listing.name}: post #${cd.postNumber} SUSPECT (${suspect.reason}); kept last good count`,
          )
          continue
        }
        teams = cd.teams
        via = `Chief Delphi post #${cd.postNumber} (${cd.method})`
      } else if (!hasParser || urlChanged) {
        // No parser, or the page moved. Write one and prove it before trusting
        // it; generate retries ten times and pings Discord on total failure.
        // No list on the site yet and a TBA key: TBA's list stands in, and the
        // give-up alert stays quiet because the roster is still known.
        const tbaStandsIn = Boolean(listing.tbaKey) && previousTeams.length === 0
        const gen = await generateTeamListParser({ eventName: listing.name, url, notifyOnGiveUp: !tbaStandsIn })
        if (!gen) {
          if (tbaStandsIn) {
            console.warn(`[roster-refresh] ${listing.name}: no team list readable on ${url}; reading TBA ${listing.tbaKey}`)
            await readTba(listing)
            continue
          }
          stats.failed++
          console.warn(`[roster-refresh] ${listing.name}: could not generate a parser for ${url}`)
          continue
        }
        await storeParser(db, listing.id, gen.script, url)
        teams = gen.teams
        via = hasParser ? 'parser regenerated (page moved)' : 'parser generated'
      } else if (parserIsStale(listing.teamListParserUpdatedAt)) {
        // A stored parser that still runs clean can quietly UNDERCOUNT a page
        // that grew a new section: Bot Bash's read 15 teams for weeks while the
        // page listed 21, and nothing in suspectRosterChange fires on a count
        // that holds steady. So every few days the parser is rewritten and
        // proven against a fresh second reading of the page. A failed rewrite
        // keeps the stored one running; nothing gets worse. The rewrite does
        // NOT post its own give-up alert: the stored parser may still read the
        // page fine, and reproofOutcome posts only when neither does.
        const gen = await generateTeamListParser({ eventName: listing.name, url, notifyOnGiveUp: false })
        let outcome = reproofOutcome(previousTeams, gen?.teams ?? null, null)
        let run: ParserRunResult | null = null
        if (outcome.use !== 'fresh') {
          run = await runTeamListParser(url, listing.teamListParser as string)
          outcome = reproofOutcome(previousTeams, gen?.teams ?? null, run)
        }
        if (gen && outcome.use === 'fresh') {
          await storeParser(db, listing.id, gen.script, url)
          teams = gen.teams
          via = 'parser re-proven'
        } else if (run?.ok && outcome.use === 'stored') {
          teams = run.teams
          via = 'stored parser (re-proof failed)'
        } else {
          if (pageDidNotLoad(run) && listing.tbaKey) {
            console.warn(`[roster-refresh] ${listing.name}: team list page did not load; reading TBA ${listing.tbaKey}`)
            await readTba(listing)
            continue
          }
          stats.failed++
          console.warn(`[roster-refresh] ${listing.name}: stored parser suspect and re-proof failed`)
          if (outcome.alert) notifyTeamListUnreadable({ eventName: listing.name, url })
          continue
        }
      } else {
        // Run the stored parser with no model call.
        const run = await runTeamListParser(url, listing.teamListParser as string)
        const ran = run.ok ? run.teams : []
        const suspect = run.ok
          ? suspectRosterChange(previousTeams, ran)
          : { suspect: true, reason: run.error }

        if (!suspect.suspect) {
          teams = ran
          via = 'stored parser'
        } else {
          // The stored parser looks broken. Rewrite it and try the fresh one.
          console.warn(`[roster-refresh] ${listing.name}: stored parser SUSPECT (${suspect.reason}); regenerating`)
          // The give-up alert is posted below, once, under the same rule as the
          // re-proof: only when no parser gives a sane roster.
          const gen = await generateTeamListParser({ eventName: listing.name, url, notifyOnGiveUp: false })
          const fresh = gen?.teams ?? []
          const freshSuspect = gen
            ? suspectRosterChange(previousTeams, fresh)
            : { suspect: true, reason: 'generation failed' }

          if (gen && !freshSuspect.suspect) {
            await storeParser(db, listing.id, gen.script, url)
            teams = fresh
            via = 'parser regenerated (was suspect)'
          } else {
            // Neither the stored nor a fresh parser gave a sane roster. Never
            // overwrite a real count with garbage: keep the last good count and
            // store the bad run REJECTED so it cannot become the next baseline.
            const badTeams = gen ? fresh : ran
            await db.insert(eventRosterSnapshots).values({
              eventListingId: listing.id,
              sourceUrl: url,
              httpStatus: 200,
              teamCount: badTeams.length,
              teams: badTeams,
              contentHash: hashTeams(badTeams),
              changed: false,
              day: siteDay,
              status: 'rejected',
              error: `suspect roster kept out: ${freshSuspect.reason ?? suspect.reason}`,
            })
            stats.failed++
            console.warn(
              `[roster-refresh] ${listing.name}: kept last good count; a fresh parser was still suspect (${freshSuspect.reason ?? suspect.reason})`,
            )
            if (pageDidNotLoad(run) && listing.tbaKey) {
              console.warn(`[roster-refresh] ${listing.name}: team list page did not load; reading TBA ${listing.tbaKey}`)
              await readTba(listing)
              continue
            }
            if (reproofOutcome(previousTeams, gen ? fresh : null, run).alert) {
              notifyTeamListUnreadable({ eventName: listing.name, url })
            }
            continue
          }
        }
      }

      // Only real FRC teams survive: the generated parser can pick a stray
      // number out of prose (a count like "8 host teams", a date, a price), so
      // every number is validated against the TBA team cache before it is stored.
      teams = await filterToKnownTeams(teams)

      // A sane roster. registeredTeamCount counts the teams IN the event, not
      // the waitlist below it, so a full event does not read as over capacity.
      // This is the count the auto-approve below writes to the public listing.
      const registeredCount = teams.filter((t) => !t.waitlisted).length
      const hash = hashTeams(teams)
      const didChange = previousSnap?.contentHash !== hash

      // Reaching here means the run already passed the suspect guard, so the
      // decision is 'approved'. Derived through decideScrapedRoster anyway, so
      // the stored status and the count-write can never drift from the rule.
      const decision = decideScrapedRoster(previousTeams, teams)

      await db.insert(eventRosterSnapshots).values({
        eventListingId: listing.id,
        sourceUrl,
        httpStatus: 200,
        teamCount: teams.length,
        teams,
        contentHash: hash,
        changed: didChange,
        day: siteDay,
        // Clean scrape: trusted like TBA and auto-approved. The public count is
        // written below, so the snapshot and the listing agree in one pass.
        status: decision.status,
      })

      // Write the public count exactly as the TBA path and approveRosterSnapshot
      // do. registeredTeamCount is machine-owned (MACHINE_OWNED_EVENT_KEYS), so
      // it needs no human-edited guard. An empty clean roster keeps whatever
      // count it had rather than resetting the card to zero.
      if (decision.writeCount && teams.length > 0) {
        await db
          .update(eventListings)
          .set({ registeredTeamCount: registeredCount, teamCountUpdatedAt: new Date(), updatedAt: new Date() })
          .where(eq(eventListings.id, listing.id))
      } else if (teams.length === 0) {
        stats.empty++
      }

      stats.fromSite++
      if (didChange) stats.changed++
      else stats.unchanged++
      console.log(`[roster-refresh] ${listing.name}: ${registeredCount} teams via ${via} (auto-approved)`)
    } catch (err) {
      stats.failed++
      console.error(`[roster-refresh] ${listing.name} (${url}): ${String(err)}`)
    }
  }
  // #endregion

  console.log(
    `[roster-refresh] ${stats.considered} listings: ${stats.changed} changed, ${stats.unchanged} unchanged, ` +
      `${stats.fromSite} read off their own site, ${stats.empty} with no roster yet, ${stats.failed} failed`,
  )
  return stats
}

// #region TBA re-check for keyless listings

/** Name reduced to letters and digits, so punctuation and spacing do not decide a match. */
function normEventName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '')
}

/**
 * A CONFIDENT TBA event for a listing that has no key, or null.
 *
 * Deliberately strict: a name that reduces to the same letters AND a second
 * signal that agrees (the exact start date, or the same city and region).
 * Attaching the wrong key would pull a different event's roster onto the
 * listing, which is worse than leaving it keyless for another day.
 */
export function findTbaMatch(
  listing: { name: string; startDate?: string | null; city?: string | null; region?: string | null },
  events: TbaEventUpsert[],
): { tbaKey: string; reason: string } | null {
  const target = normEventName(listing.name)
  if (target.length < 4) return null
  const acronym = (s: string) =>
    s.split(/[^A-Za-z0-9]+/).filter((w) => w && !/^(the|of|and|at|for|a)$/i.test(w)).map((w) => w[0]).join('').toLowerCase()
  for (const ev of events) {
    const evName = normEventName(ev.name)
    // A listing seeded from a flyer often carries a short name while TBA holds
    // the full one: "Grand Rapids Girls" for "Grand Rapids Girls Robotics
    // Competition", "Bot Bash" for "Great Lakes Bay Bot Bash", "WMRI" for "West
    // Michigan Robotics Invitational". A contained name (either way) of at
    // least 7 letters, or an acronym of 4+, counts as a name match. The second
    // signal below is what confirms it, and it is stricter for the loose forms.
    const exact = evName === target
    const contained = Math.min(evName.length, target.length) >= 7 && (evName.includes(target) || target.includes(evName))
    const acro = target.length >= 4 && target.length <= 6 && acronym(ev.name) === target
    if (!exact && !contained && !acro) continue

    const sameRegion = Boolean(listing.region && ev.stateProv && listing.region.toUpperCase() === ev.stateProv.toUpperCase())
    const sameCity = Boolean(listing.city && ev.city && normEventName(listing.city) === normEventName(ev.city))
    // TBA often starts an event a day early for load-in: a listing's date that
    // falls inside TBA's span, or a day either side of it, is the same event.
    const dayMs = 86_400_000
    const inSpan = (() => {
      if (!listing.startDate || !ev.startDate) return false
      const d = Date.parse(listing.startDate)
      const a = Date.parse(ev.startDate) - dayMs
      const b = Date.parse(ev.endDate ?? ev.startDate) + dayMs
      return d >= a && d <= b
    })()

    if (exact && listing.startDate && ev.startDate && listing.startDate === ev.startDate) {
      return { tbaKey: ev.tbaKey, reason: 'name + start date' }
    }
    if ((exact || contained) && sameRegion && sameCity) return { tbaKey: ev.tbaKey, reason: 'name + city/region' }
    if ((exact || contained) && inSpan && (sameRegion || !listing.region)) return { tbaKey: ev.tbaKey, reason: 'name + dates' }
    if (acro && inSpan && sameRegion) return { tbaKey: ev.tbaKey, reason: 'acronym + dates + region' }
  }
  return null
}

/**
 * Attach a TBA key to published listings that have none.
 *
 * Off-season events are often coded in TBA only a few days before they run, so
 * a listing we found first on Chief Delphi sits keyless until then. This pass
 * re-checks TBA for a confident match and writes the key, which lets the normal
 * roster refresh (and, once the event starts, its authoritative TBA roster)
 * take over. It NEVER overwrites a human-set key, and it never takes a key that
 * already belongs to another listing (tbaKey is unique).
 */
async function processTbaRecheck(
  db: ReturnType<typeof getDb>,
): Promise<{ considered: number; matched: number; failed: number }> {
  // Upcoming or recently finished. A key that appears after the event is still
  // worth having for its final roster; something that ran months ago is not.
  const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)

  const listed = await db
    .select({
      id: eventListings.id,
      name: eventListings.name,
      startDate: eventListings.startDate,
      seasonYear: eventListings.seasonYear,
      city: eventListings.city,
      region: eventListings.region,
      humanEditedFields: eventListings.humanEditedFields,
      tbaKey: eventListings.tbaKey,
    })
    .from(eventListings)
    .where(
      and(
        eq(eventListings.status, 'published'),
        // A manual listing is not ours to key: its roster is the owner's, and a
        // TBA key would only invite a later read over the top of what they typed.
        ne(eventListings.teamListMode, 'manual'),
        or(isNull(eventListings.startDate), gte(eventListings.startDate, cutoff)),
      ),
    )

  if (listed.length === 0) return { considered: 0, matched: 0, failed: 0 }

  const currentYear = new Date().getFullYear()
  const years = new Set<number>([currentYear, currentYear + 1])
  for (const l of listed) {
    if (l.seasonYear) years.add(l.seasonYear)
    else if (l.startDate) years.add(Number(l.startDate.slice(0, 4)))
  }

  // One TBA request per season, reusing the same client the discovery connector
  // uses. skipTeams: we only want the event list, not four hundred rosters.
  const connector = new TbaEventsConnector()
  const offseasonByYear = new Map<number, TbaEventUpsert[]>()
  // Every key TBA knows per season, to spot a listing carrying a key that does
  // not exist (Stay Classy held 2026cascc, a 404, while TBA listed 2026casan1).
  const knownKeysByYear = new Map<number, Set<string>>()
  for (const year of years) {
    try {
      const res = await connector.run(year, { skipTeams: true })
      knownKeysByYear.set(year, new Set(res.events.map((e) => e.tbaKey)))
      offseasonByYear.set(
        year,
        res.events.filter((e) => e.eventType != null && OFFSEASON_EVENT_TYPES.has(e.eventType)),
      )
    } catch (err) {
      console.error(`[roster-recheck] TBA fetch ${year}: ${String(err)}`)
    }
    await delay(250)
  }

  let matched = 0
  let failed = 0
  for (const l of listed) {
    if (l.tbaKey) {
      // A listing with a key is only reconsidered when TBA does not know that
      // key at all for its season. A key TBA knows is never second-guessed.
      const year = Number(l.tbaKey.slice(0, 4))
      const known = knownKeysByYear.get(year)
      if (!known || known.has(l.tbaKey)) continue
    }
    // A key a person deliberately set (or cleared) is theirs; never touch it.
    if (isHumanEdited(l.humanEditedFields, 'tbaKey')) continue

    const year = l.seasonYear ?? (l.startDate ? Number(l.startDate.slice(0, 4)) : currentYear)
    const events = offseasonByYear.get(year) ?? []
    const match = findTbaMatch(l, events)
    if (!match) continue

    // tbaKey is unique. If the key already sits on another listing, this is a
    // duplicate of it, not a new key to write. Leave it for a human to merge.
    const [taken] = await db
      .select({ id: eventListings.id })
      .from(eventListings)
      .where(eq(eventListings.tbaKey, match.tbaKey))
      .limit(1)
    if (taken) {
      console.log(`[roster-recheck] ${l.name}: TBA ${match.tbaKey} already on another listing; left keyless`)
      continue
    }

    try {
      await db
        .update(eventListings)
        // Guard the write too: only if the key is still null, so two overlapping
        // passes cannot both claim it.
        .set({ tbaKey: match.tbaKey, updatedAt: new Date() })
        .where(and(eq(eventListings.id, l.id), l.tbaKey ? eq(eventListings.tbaKey, l.tbaKey) : isNull(eventListings.tbaKey)))
      matched++
      console.log(`[roster-recheck] ${l.name}: attached TBA key ${match.tbaKey} (${match.reason})`)

      // The daily TBA sweep files this same event as a candidate whenever the
      // listing has no key, because discovery dedupes on tba_key alone. Now
      // that the key sits on the listing, its pending twin is a duplicate:
      // close it and point it at the listing so it leaves the review queue.
      const closed = await db
        .update(eventListingCandidates)
        .set({ status: 'duplicate', matchedListingId: l.id, rejectionReason: `Same event as the published "${l.name}" listing; TBA key ${match.tbaKey} attached to it.`, updatedAt: new Date() })
        .where(and(eq(eventListingCandidates.tbaKey, match.tbaKey), eq(eventListingCandidates.status, 'pending')))
        .returning({ id: eventListingCandidates.id })
      if (closed.length > 0) console.log(`[roster-recheck] ${l.name}: closed ${closed.length} duplicate candidate(s)`)
    } catch (err) {
      failed++
      console.error(`[roster-recheck] ${l.name}: ${String(err)}`)
    }
  }

  return { considered: listed.length, matched, failed }
}

// #endregion
