import { describe, it, expect } from 'bun:test'
import { htmlHasForm } from '../src/connectors/playwright-render.js'
import { signupPageRefusal } from '../src/listings/refresh-rules.js'

// Rutland's /practice-field (2026-12-03): a field page that says to email,
// with a newsletter form in the footer and the site menu in the nav.
const RUTLAND = `<html><body>
<nav><a href="/practice-field">Practice Field</a><a href="/contact">Contact Us</a></nav>
<h1>Southern VT FRC Practice Field</h1>
<p>To schedule time on the field, contact info@rutlandrobotics.org</p>
<footer><form><input type="email" name="email"><input type="text" name="fname"><select name="x"></select><button>Sign Up</button></form></footer>
</body></html>`

describe('a sign-up link needs a form on its page', () => {
  it('an email-only field page has no form, even with a footer newsletter form', () => {
    expect(htmlHasForm(RUTLAND)).toBe(false)
    expect(signupPageRefusal('https://www.rutlandarearobotics.org/practice-field', { hasForm: false })).toBe(
      'no form on the sign-up page',
    )
  })

  it('a page that did not load (a 404) is refused', () => {
    expect(signupPageRefusal('https://www.rutlandarearobotics.org/contact', null)).toBe('sign-up page did not load')
  })

  it('a request form on the page counts', () => {
    expect(htmlHasForm('<main><form><input name="team"><textarea name="msg"></textarea></form></main>')).toBe(true)
    expect(htmlHasForm('<form><input type="date" name="day"></form>')).toBe(true)
  })

  it('an embedded or linked form service counts', () => {
    expect(htmlHasForm('<iframe src="https://docs.google.com/forms/d/e/abc/viewform?embedded=true"></iframe>')).toBe(true)
    expect(htmlHasForm('<p><a href="https://forms.gle/HfKxRAJK7Up7VYYX6">Request time</a></p>')).toBe(true)
    expect(htmlHasForm('<nav><a href="https://forms.gle/x">Form</a></nav><p>Email us</p>')).toBe(false)
  })

  it('a form or booking host passes on its URL alone', () => {
    expect(signupPageRefusal('https://docs.google.com/forms/d/e/abc/viewform', null)).toBeNull()
    expect(signupPageRefusal('https://calendly.com/team/field', { hasForm: false })).toBeNull()
    expect(signupPageRefusal('https://team2471.org/STEMnasium-signup', { hasForm: true })).toBeNull()
  })
})
