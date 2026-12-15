/**
 * The organiser's own page wins over TBA on where an event is.
 */
import { describe, it, expect } from 'bun:test'
import { organiserLocation } from '../src/listings/read-candidates.js'

const tba = { venueName: "Carleton University Raven's Nest", address: '9376 University Rd', city: 'Ottawa', region: 'ON' }

describe('organiserLocation', () => {
  it('takes the address quoted from the organiser site over TBA (2026onccc)', () => {
    const out = organiserLocation(
      tba,
      { address: '1125 Colonel By Drive', city: 'Ottawa' },
      {
        address: { quote: 'ADDRESS\n1125 Colonel By Drive, Ottawa, ON', source: 'https://carletoncc.ca/contact.html' },
        city: { quote: 'Ottawa, Ontario, Canada', source: 'https://carletoncc.ca/' },
      },
    )
    expect(out).toEqual({ address: '1125 Colonel By Drive', latitude: null, longitude: null })
  })

  it('keeps TBA when the quote came from TBA itself', () => {
    expect(
      organiserLocation(tba, { address: '1 Other St' }, { address: { quote: 'x', source: 'https://www.thebluealliance.com/event/2026onccc' } }),
    ).toEqual({})
  })

  it('keeps TBA when the quote has no page behind it', () => {
    expect(organiserLocation(tba, { address: '1 Other St' }, { address: { quote: 'x', source: 'thread' } })).toEqual({})
    expect(organiserLocation(tba, { address: '1 Other St' }, {})).toEqual({})
  })

  it('changes nothing when both say the same', () => {
    expect(
      organiserLocation(tba, { city: 'ottawa' }, { city: { quote: 'Ottawa', source: 'https://carletoncc.ca/' } }),
    ).toEqual({})
  })
})
