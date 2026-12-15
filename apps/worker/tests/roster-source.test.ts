import { describe, it, expect } from 'vitest'
import { chooseRosterSource, decideScrapedRoster, findTbaMatch } from '../src/listings/roster-refresh.js'
import type { TbaEventUpsert } from '../src/connectors/tba-events.js'
import type { RosterTeam } from '@the-tool-pit/db'

const t = (...nums: number[]): RosterTeam[] => nums.map((number) => ({ number, robot: null }))

// The one rule these tests exist to pin: an event's OWN site is the roster
// source, and TBA's list is read only when the site has none (Filip,
// 2026-12-14: the organiser's website usually has better data).
const TODAY = '2026-07-15'

describe('chooseRosterSource', () => {
  it('prefers the website before the event starts even when a tbaKey exists', () => {
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: 'https://x/teams', startDate: '2026-07-20' }, TODAY),
    ).toBe('site')
  })

  it('keeps the website while the event runs, even with a tbaKey', () => {
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: 'https://x/teams', startDate: '2026-07-14', endDate: TODAY }, TODAY),
    ).toBe('site')
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: 'https://x/teams', startDate: TODAY }, TODAY),
    ).toBe('site')
  })

  it('after the event keeps the last site count, or reads TBA when the site never gave a list', () => {
    const over = { tbaKey: '2026miket', teamListUrl: 'https://x/teams', startDate: '2026-07-10', endDate: '2026-07-11' }
    expect(chooseRosterSource({ ...over, hasSiteRoster: true }, TODAY)).toBeNull()
    expect(chooseRosterSource({ ...over, hasSiteRoster: false }, TODAY)).toBe('tba')
  })

  it('missing startDate means not started, so the website wins when it exists', () => {
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: 'https://x/teams', startDate: null }, TODAY),
    ).toBe('site')
  })

  it('uses TBA when that is the only source', () => {
    expect(chooseRosterSource({ tbaKey: '2026miket', teamListUrl: null, startDate: '2026-07-20' }, TODAY)).toBe('tba')
  })

  it('uses the website when that is the only source, up to and including the last day', () => {
    expect(
      chooseRosterSource({ tbaKey: null, teamListUrl: 'https://x/teams', startDate: '2026-07-14', endDate: TODAY }, TODAY),
    ).toBe('site')
    expect(chooseRosterSource({ tbaKey: null, teamListUrl: 'https://x/teams', startDate: TODAY }, TODAY)).toBe('site')
  })

  // Blue Streaks Blitz: the page was cleared after the event and read as a
  // broken parser four days later.
  it('stops scraping a website-only listing once the event is over', () => {
    expect(
      chooseRosterSource({ tbaKey: null, teamListUrl: 'https://x/teams', startDate: '2026-07-10', endDate: '2026-07-11' }, TODAY),
    ).toBeNull()
    // No endDate: the start date is the last day.
    expect(chooseRosterSource({ tbaKey: null, teamListUrl: 'https://x/teams', startDate: '2026-01-01' }, TODAY)).toBeNull()
  })

  it('keeps reading TBA after the event when a key exists', () => {
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: null, startDate: '2026-07-10', endDate: '2026-07-11' }, TODAY),
    ).toBe('tba')
  })

  it('reads nothing for a cancelled event', () => {
    expect(
      chooseRosterSource({ tbaKey: null, teamListUrl: 'https://x/teams', startDate: '2026-07-20', eventStatus: 'cancelled' }, TODAY),
    ).toBeNull()
    expect(
      chooseRosterSource({ tbaKey: '2026miket', teamListUrl: null, startDate: '2026-07-10', eventStatus: 'cancelled' }, TODAY),
    ).toBeNull()
  })

  it('returns null when there is nothing to read', () => {
    expect(chooseRosterSource({ tbaKey: null, teamListUrl: null, startDate: '2026-07-20' }, TODAY)).toBeNull()
  })
})

describe('findTbaMatch', () => {
  const events: TbaEventUpsert[] = [
    {
      tbaKey: '2026miket',
      eventCode: 'miket',
      year: 2026,
      name: 'Kettering Kickoff',
      shortName: 'Kettering',
      startDate: '2026-09-12',
      endDate: '2026-09-13',
      week: null,
      eventType: 99,
      eventTypeString: 'Offseason',
      city: 'Flint',
      stateProv: 'MI',
      country: 'USA',
      venue: 'Kettering University',
      address: '1700 University Ave',
      website: null,
    },
  ]

  it('matches on normalised name plus exact start date', () => {
    const m = findTbaMatch({ name: 'Kettering Kickoff!', startDate: '2026-09-12', city: null, region: null }, events)
    expect(m?.tbaKey).toBe('2026miket')
    expect(m?.reason).toBe('name + start date')
  })

  it('matches on name plus city and region when dates are absent', () => {
    const m = findTbaMatch({ name: 'kettering  kickoff', startDate: null, city: 'Flint', region: 'mi' }, events)
    expect(m?.tbaKey).toBe('2026miket')
    expect(m?.reason).toBe('name + city/region')
  })

  it('refuses a name match with no corroborating signal', () => {
    expect(
      findTbaMatch({ name: 'Kettering Kickoff', startDate: '2026-08-01', city: 'Detroit', region: 'MI' }, events),
    ).toBeNull()
  })

  it('refuses a different event outright', () => {
    expect(
      findTbaMatch({ name: 'Bunnybots', startDate: '2026-09-12', city: 'Flint', region: 'MI' }, events),
    ).toBeNull()
  })

  it('matches when the listing name is a shortened form of the TBA name', () => {
    // "Grand Rapids Girls" (seeded from a flyer) vs "Grand Rapids Girls
    // Robotics Competition" (TBA's full name): a prefix, corroborated by
    // city + region. This is the case that left 2026miwyo keyless.
    const gr: TbaEventUpsert[] = [{ ...events[0], tbaKey: '2026miwyo', eventCode: 'miwyo', name: 'Grand Rapids Girls Robotics Competition', shortName: 'Grand Rapids Girls', startDate: '2026-09-25', city: 'Allendale', stateProv: 'MI' }]
    const m = findTbaMatch({ name: 'Grand Rapids Girls', startDate: '2026-09-26', city: 'Allendale', region: 'MI' }, gr)
    expect(m?.tbaKey).toBe('2026miwyo')
    expect(m?.reason).toBe('name + city/region')
  })

  it('does not treat a short shared prefix as a match', () => {
    const gr: TbaEventUpsert[] = [{ ...events[0], tbaKey: '2026mixx', name: 'Grand Championship', city: 'Flint', stateProv: 'MI' }]
    expect(findTbaMatch({ name: 'Grand', startDate: null, city: 'Flint', region: 'MI' }, gr)).toBeNull()
  })
})

// The rule CHANGE 1 added: a site-scraped roster auto-approves and writes the
// public count when it reads cleanly, and is HELD (never auto-written) when the
// suspect guard fires. decideScrapedRoster is the single source of that split,
// so the loop's stored status and count-write cannot drift from it.
describe('decideScrapedRoster (auto-approve vs held)', () => {
  it('clean unchanged roster: approved, writes the count', () => {
    const d = decideScrapedRoster(t(503, 247, 8728, 226), t(503, 247, 8728, 226))
    expect(d.status).toBe('approved')
    expect(d.writeCount).toBe(true)
  })

  it('clean growth (a superset): approved, writes the count', () => {
    const d = decideScrapedRoster(t(503, 247, 8728), t(503, 247, 8728, 226, 1114))
    expect(d.status).toBe('approved')
    expect(d.writeCount).toBe(true)
  })

  it('first roster on a brand-new listing (no previous): approved', () => {
    const d = decideScrapedRoster([], t(254, 1678, 118, 148, 33, 217, 1114, 610))
    expect(d.status).toBe('approved')
    expect(d.writeCount).toBe(true)
  })

  it('minor churn keeping more than half: approved', () => {
    const d = decideScrapedRoster(t(11, 22, 33, 44), t(11, 22, 33, 99))
    expect(d.status).toBe('approved')
    expect(d.writeCount).toBe(true)
  })

  it('leaked slot indices: held, no count write', () => {
    const d = decideScrapedRoster(t(503, 247, 8728, 226), t(1, 2, 3, 4, 5, 6, 7, 8))
    expect(d.status).toBe('rejected')
    expect(d.writeCount).toBe(false)
    expect(d.reason).toBeTruthy()
  })

  it('roster emptied while the last one was not: held', () => {
    const d = decideScrapedRoster(t(503, 247, 8728, 226), [])
    expect(d.status).toBe('rejected')
    expect(d.writeCount).toBe(false)
  })

  it('more than half the teams vanished without being a superset: held', () => {
    const d = decideScrapedRoster(t(11, 22, 33, 44, 55, 66), t(11, 77))
    expect(d.status).toBe('rejected')
    expect(d.writeCount).toBe(false)
  })
})

describe('findTbaMatch: short and flyer names', () => {
  const ev = (o: Partial<import('../src/connectors/tba-events.js').TbaEventUpsert>) => ({ tbaKey: 'x', name: '', startDate: null, endDate: null, city: null, stateProv: null, eventType: 99, ...o }) as never
  const events = [
    ev({ tbaKey: '2026mimid1', name: 'Great Lakes Bay Bot Bash', startDate: '2026-10-30', endDate: '2026-10-31', city: 'Midland', stateProv: 'MI' }),
    ev({ tbaKey: '2026wmri', name: 'West Michigan Robotics Invitational', startDate: '2026-10-24', endDate: '2026-10-24', city: 'Zeeland', stateProv: 'MI' }),
    ev({ tbaKey: '2026mnros', name: 'Minnesota Robotics Invitational', startDate: '2026-10-03', endDate: '2026-10-03', city: 'Roseville', stateProv: 'MN' }),
  ]
  it('matches a suffix name inside TBA span', () => {
    expect(findTbaMatch({ name: 'Bot Bash', startDate: '2026-10-31', city: 'Midland', region: 'MI' }, events)?.tbaKey).toBe('2026mimid1')
  })
  it('matches an acronym only with dates and region', () => {
    expect(findTbaMatch({ name: 'WMRI', startDate: '2026-10-24', city: 'Zeeland', region: 'MI' }, events)?.tbaKey).toBe('2026wmri')
    expect(findTbaMatch({ name: 'WMRI', startDate: '2026-11-24', city: 'Zeeland', region: 'MI' }, events)).toBeNull()
    expect(findTbaMatch({ name: 'MRI', startDate: '2026-10-03', city: null, region: 'MN' }, events)).toBeNull()
  })
})
