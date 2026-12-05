import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

// Full feature walkthrough against the demo (mock) backend. Start the app first:
//   npm run dev -- -p 3001   then   npm run test:e2e
// Override the URL with E2E_URL. Failure screenshots go to tests/output/.
const FIX = path.join(import.meta.dirname, 'fixtures');
const OUT = path.join(import.meta.dirname, 'output');
fs.mkdirSync(OUT, { recursive: true });
const B = process.env.E2E_URL ?? 'http://localhost:3001';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, acceptDownloads: true });
const errors = [], fails = [], passes = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
  p.on('console', (m) => m.type() === 'error' && !/hydrat|DevTools|favicon/i.test(m.text()) && errors.push(`${tag} console: ${m.text().slice(0, 200)}`));
};
const ok = (c, m) => (c ? passes : fails).push(m);
async function section(name, fn) {
  try { await fn(); passes.push('§ ' + name); console.log('✓', name); }
  catch (e) {
    const line = (e.stack.match(/full\.mjs:(\d+)/) || [])[1];
    fails.push(`§ ${name} (line ${line}): ${e.message.split('\n')[0]}`);
    console.log('✗', name, 'line', line, '—', e.message.split('\n').slice(0, 3).join(' | '));
    const slug = name.slice(0, 12).replace(/\W/g, '_');
    for (const [t, p] of [['c', c], ['w', w], ['a', a]]) await p.screenshot({ path: path.join(OUT, `fail-${slug}-${t}.png`) }).catch(() => {});
  }
}
const page = async (tag, wide) => { const p = await ctx.newPage(); watch(p, tag); if (wide) await p.setViewportSize({ width: 1300, height: 900 }); return p; };
const roleOf = (phone) => (phone === '9999900000' ? 'admin' : /^99999100/.test(phone) || phone === '9876500002' ? 'worker' : 'customer');
async function loginAs(p, phone, role = roleOf(phone)) {
  await p.goto(B + '/login/' + role);
  await p.getByLabel('Mobile number').fill(phone);
  await p.getByRole('button', { name: 'Send OTP' }).click();
  await p.getByLabel('Digit 1').fill('123456');
  await p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10000 });
  await p.waitForTimeout(500);
}
async function logout(p) {
  await p.goto(B + (p.url().includes('/admin') ? '/admin' : p.url().includes('/w') ? '/w/profile' : '/c/profile'));
  await p.getByRole('button', { name: 'Log out' }).click();
  await p.waitForURL(/login/);
}
const db = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('kamvale.mockdb.v4')));
const otpOf = async (p, scope) => (await (scope ?? p).locator('p.tracking-\\[0\\.4em\\]').first().innerText()).trim();
// The customer's card for one worker on the live job screen.
const card = (p, name) => p.locator('section > div.rounded-2xl').filter({ hasText: name });

const c = await page('customer');
const w = await page('worker');
const a = await page('admin', true);

await section('Welcome: English only, shown once', async () => {
  await c.goto(B + '/');
  await c.waitForURL(/welcome/);
  ok(await c.getByRole('radio').count() === 0, 'no language choice');
  ok(!/[\u0900-\u097F]/.test(await c.locator('body').innerText()), 'no Hindi text');
  await c.getByRole('button', { name: /Customer/ }).click();
  await c.waitForURL(/login\/customer/);
  await c.getByRole('heading', { name: 'Customer login' }).waitFor();
  await c.goto(B + '/');
  await c.waitForURL(/login/); // welcome skipped on later launches
});

await section('Login validation and wrong OTP', async () => {
  await c.goto(B + '/login');
  await c.getByLabel('Mobile number').fill('12345');
  await c.getByRole('button', { name: 'Send OTP' }).click();
  await c.getByText('Enter a valid 10-digit mobile number').waitFor();
  await c.getByLabel('Mobile number').fill('9876500001');
  await c.getByRole('button', { name: 'Send OTP' }).click();
  await c.getByLabel('Digit 1').fill('111111');
  await c.getByText(/Wrong OTP. 2 tries left/).waitFor();
});

await section('New customer: onboarding → home', async () => {
  await c.getByLabel('Digit 1').fill('123456');
  await c.waitForURL(/onboarding/);
  await c.getByLabel('Your full name').fill('Test Customer');
  await c.getByRole('button', { name: 'Continue' }).click();
  await c.waitForURL(/\/c$/);
  await c.getByText('Hello, Test').waitFor();
});

await section('Customer profile: rename, no language switch', async () => {
  await c.goto(B + '/c/profile');
  await c.getByLabel('Full name').fill('Test Customer Two');
  await c.getByRole('button', { name: 'Save' }).click();
  await c.getByText('Test Customer Two').first().waitFor();
  ok(await c.getByText('Language').count() === 0, 'no language switch on customer profile');
});

await section('Route guard: customer cannot open admin/worker', async () => {
  await c.goto(B + '/admin');
  await c.waitForURL(/\/c$/);
  await c.goto(B + '/w');
  await c.waitForURL(/\/c$/);
});

await section('New worker: onboarding → register → pending → demo approve → online', async () => {
  await loginAs(w, '9876500002');
  await w.waitForURL(/onboarding/);
  await w.getByLabel('Your full name').fill('Test Worker');
  ok(await w.getByRole('button', { name: /Find work/ }).count() === 0, 'role preset from worker login');
  await w.getByRole('button', { name: 'Continue' }).click();
  await w.waitForURL(/\/w\/register/);
  await w.getByRole('button', { name: /Loading & Unloading/ }).click();
  await w.getByRole('button', { name: /Furniture Moving/ }).click();
  await w.getByLabel('Home area').selectOption('Transport Nagar');
  // Photo, age and ID are required before the profile can be submitted.
  await w.getByLabel('Age').fill('16');
  await w.getByRole('button', { name: 'Submit for verification' }).click();
  await w.getByText('Your photo: Required').waitFor();
  await w.getByLabel('Photo', { exact: true }).setInputFiles(path.join(FIX, 'photo.jpg'));
  await w.waitForTimeout(500);
  await w.getByRole('button', { name: 'Submit for verification' }).click();
  await w.getByText('Enter your age (18 to 70)').waitFor();
  await w.getByLabel('Age').fill('30');
  await w.getByRole('button', { name: 'Submit for verification' }).click();
  await w.getByText('Identity document: Required').waitFor();
  await w.locator('input[type=file][accept*="pdf"]').setInputFiles(path.join(FIX, 'id.pdf'));
  await w.getByText('Uploaded').waitFor();
  await w.getByLabel('Bank name').fill('SBI');
  await w.getByLabel('Account no. (last 4)').fill('4321');
  await w.getByLabel('UPI ID').fill('test@upi');
  await w.getByRole('button', { name: 'Submit for verification' }).click();
  await w.waitForURL(/\/w$/);
  await w.getByText('Your profile is under verification').first().waitFor();
  await w.getByRole('switch').click();
  ok(await w.getByRole('dialog').getByText('Available after an admin verifies your profile', { exact: false }).isVisible(), 'pending toggle explains approval');
  await w.keyboard.press('Escape');
  ok((await w.getByRole('switch').getAttribute('aria-checked')) === 'false', 'stays offline while pending');
  await w.goto(B + '/w/jobs');
  await w.getByText('Your profile is under verification').waitFor();
  await w.goto(B + '/w');
  ok(await w.getByText('Complete your profile').count() === 0, 'complete profile has no checklist');
  await w.getByRole('button', { name: 'Approve me now (demo)' }).click();
  await w.getByText('Verified Kamvale Partner').waitFor({ timeout: 8000 });
  const sw = w.getByRole('switch');
  ok(!(await sw.isDisabled()) && (await sw.getAttribute('aria-checked')) === 'true', 'online after approval');
  await sw.click();
  await w.waitForTimeout(500);
  ok((await sw.getAttribute('aria-checked')) === 'false', 'toggle off');
  // Offline workers get no jobs at all.
  await w.getByText(/no job alerts or requests until you turn this on/).waitFor();
  await w.goto(B + '/w/jobs');
  await w.getByRole('button', { name: 'Within 10 km' }).click();
  await w.waitForTimeout(500);
  ok(await w.getByText('Load furniture into tempo').count() === 0, 'offline: no nearby jobs');
  await w.goto(B + '/w');
  await sw.click();
  await w.waitForTimeout(500);
  ok((await sw.getAttribute('aria-checked')) === 'true', 'toggle on');
});

await section('Worker: nearby jobs list, radius chips, map view, accept from detail', async () => {
  await w.goto(B + '/w/jobs');
  ok(await w.getByRole('button', { name: 'Within 2.5 km' }).getAttribute('aria-pressed') === 'true', 'default radius 2.5 km');
  await w.getByRole('button', { name: 'Within 5 km' }).click();
  await w.waitForTimeout(500);
  await w.getByRole('button', { name: 'Within 10 km' }).click();
  await w.getByText('Load furniture into tempo').waitFor({ timeout: 8000 });
  await w.getByText('3 tonnes').first().waitFor();
  await w.getByRole('tab', { name: /Map View/ }).click();
  await w.locator('.leaflet-container').waitFor();
  await w.getByRole('tab', { name: /List View/ }).click();
  await w.getByRole('link', { name: 'View details' }).first().click();
  await w.waitForURL(/\/w\/jobs\//);
  await w.getByRole('button', { name: 'Accept Job' }).click();
  await w.waitForURL(/\/w\/bookings\//);
  await w.getByText('Your spot is confirmed!').waitFor();
  await w.getByText(/1 of 3 slots filled/).waitFor();
});

await section('Worker profile: details, no language switch, edit returns to profile', async () => {
  await w.goto(B + '/w/profile');
  await w.getByText('Verified Kamvale Partner').first().waitFor();
  await w.getByText('test@upi').waitFor();
  await w.getByText('30 years').waitFor();
  await w.getByText('Privacy').waitFor();
  await w.getByText('SBI ••4321').waitFor();
  await w.getByText('Uploaded', { exact: true }).waitFor();
  ok(await w.getByText('Language').count() === 0, 'no language switch on worker profile');
  await w.getByRole('link', { name: 'Edit profile' }).click();
  await w.waitForURL(/register/);
  await w.getByLabel('Short bio').fill('Strong and careful');
  await w.getByRole('button', { name: 'Save' }).click();
  await w.waitForURL(/\/w\/profile$/);
  await w.getByText('Strong and careful').waitFor();
});

await section('Separate logins: wrong-role numbers are refused', async () => {
  const x = await page('roles');
  await x.goto(B + '/login/customer');
  await x.getByLabel('Mobile number').fill('9999910001');
  await x.getByRole('button', { name: 'Send OTP' }).click();
  await x.getByLabel('Digit 1').fill('123456');
  await x.getByText('This number is registered as a Kamvale Partner').waitFor();
  ok(x.url().includes('/login'), 'stays on login');
  await x.goto(B + '/login/admin');
  await x.getByRole('heading', { name: 'Admin login' }).waitFor();
  await x.getByLabel('Mobile number').fill('9999900001');
  await x.getByRole('button', { name: 'Send OTP' }).click();
  await x.getByLabel('Digit 1').fill('123456');
  await x.getByText('This number is registered as a Customer').waitFor();
  await x.getByLabel('Mobile number').fill('9876599999');
  await x.getByRole('button', { name: 'Send OTP' }).click();
  await x.getByLabel('Digit 1').fill('123456');
  await x.getByText('not an admin account').waitFor();
  await x.goto(B + '/login/worker'); // each role has its own screen; no tabs to switch
  await x.getByRole('heading', { name: 'Kamvale Partner login' }).waitFor();
  ok(await x.getByRole('button', { name: /Ramesh Yadav/ }).count() === 1 && await x.getByRole('button', { name: /Amit Sharma/ }).count() === 0, 'demo list filtered by role');
  // Each role gets its own screen: no tabs offering the other two.
  ok(await x.getByRole('tab', { name: /Customer|Partner|Admin/ }).count() === 0, 'no role tabs on the login screen');
  ok(await x.getByRole('heading', { name: /Customer login|Admin login/ }).count() === 0, 'only this role\'s heading');
  await x.getByRole('link', { name: /Change role/ }).click();
  await x.waitForURL(/welcome/);
  ok(true, 'change role returns to the role chooser');
  await x.close();
});

await section('Login links while already signed in', async () => {
  const x = await page('links', true);
  const homes = { customer: /\/c$/, worker: /\/w$/, admin: /\/admin$/ };
  const label = { customer: 'Customer', worker: 'Kamvale Partner', admin: 'Admin' };
  const as = { customer: ['9999900001', 'Amit Sharma'], worker: ['9999910001', 'Ramesh Yadav'], admin: ['9999900000', null] };
  const roles = Object.keys(homes);
  for (const r of roles) {
    await x.goto(B + '/login/' + r); // signed out: each link shows its own form
    await x.getByRole('heading', { name: `${label[r]} login` }).waitFor();
    ok(await x.getByText(/You are signed in as/).count() === 0, `signed out: /login/${r} shows its form`);
  }
  for (const me of roles) {
    await loginAs(x, as[me][0], me);
    await x.waitForURL(homes[me]);
    for (const r of roles) {
      await x.goto(B + '/login/' + r);
      if (r === me) {
        await x.waitForURL(homes[me]);
        ok(true, `${me}: own link goes to own home`);
        continue;
      }
      await x.getByText(new RegExp(`You are signed in as .*\\(${label[me]}\\)`)).waitFor();
      if (as[me][1]) ok(await x.getByText(as[me][1]).count() > 0, `${me}: prompt names the account`);
      await x.waitForTimeout(800);
      ok(new URL(x.url()).pathname === '/login/' + r, `${me}: /login/${r} stays put`);
      ok(await x.getByRole('button', { name: /Ramesh Yadav|Amit Sharma/ }).count() === 0, `${me}: no demo list on /login/${r}`);
    }
    // "Open my app" goes back without signing out.
    const target = roles.find((r) => r !== me);
    await x.goto(B + '/login/' + target);
    await x.getByRole('link', { name: `Open my ${label[me]} app` }).click();
    await x.waitForURL(homes[me]);
    // "Sign out and continue" lands on the form of the link that was opened.
    await x.goto(B + '/login/' + target);
    await x.getByRole('button', { name: 'Sign out and continue' }).click();
    await x.getByRole('heading', { name: `${label[target]} login` }).waitFor();
    await x.getByRole('button', { name: 'Send OTP' }).waitFor();
    ok(true, `${me}: sign out and continue shows the ${target} form`);
  }
  await x.close();
});

await section('Customer: quick job with photo + scheduled time, then cancel', async () => {
  await c.goto(B + '/c/post');
  await c.getByLabel('Job type').selectOption({ label: 'Cleaning' });
  await c.getByLabel(/^Title/).fill('Office clean');
  await c.locator('input[type=file]').setInputFiles(path.join(FIX, 'photo.jpg'));
  await c.getByRole('button', { name: 'Schedule' }).click();
  const d = new Date(Date.now() + 86400_000); const v = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  await c.getByLabel('Start time').fill(v);
  await c.getByLabel('Estimated duration').selectOption('120');
  await c.getByText('₹660').waitFor(); // 2 × 300 labour + 10% service fee
  await c.getByRole('button', { name: 'Post Request' }).click();
  await c.waitForURL(/\/c\/jobs\//);
  await c.getByText('Finding nearby partners…').waitFor();
  await c.getByRole('button', { name: 'Cancel Request' }).click();
  await c.getByRole('dialog').getByRole('button', { name: 'Cancel Request' }).click();
  await c.waitForURL(/\/c$/);
  const s = await db(c);
  ok(s.jobs.find((j) => j.title === 'Office clean')?.status === 'cancelled', 'job cancelled');
  ok(!!s.jobs.find((j) => j.title === 'Office clean')?.photo_url?.startsWith('data:image'), 'photo stored');
});

await section('Full quick job: 2 workers, OTP lockout, extra time reject, pay fail then success, reviews', async () => {
  await logout(c);
  await loginAs(c, '9999900001'); // Amit
  await logout(w);
  await loginAs(w, '9999910001'); // Ramesh
  const w2 = await page('worker2');
  await loginAs(w2, '9999910003'); // Mahesh
  await c.goto(B + '/c/post');
  await c.getByLabel('Job type').selectOption({ label: 'Furniture Moving' });
  await c.getByLabel(/^Title/).fill('Two worker test');
  await c.getByRole('button', { name: 'Post Request' }).click();
  await c.waitForURL(/\/c\/jobs\//);
  const jobUrl = c.url();
  await w.getByText('New quick job nearby!').waitFor({ timeout: 8000 });
  await w.getByRole('button', { name: 'Accept Job' }).click();
  await w.waitForURL(/\/w\/bookings\//);
  await c.getByText('1 of 2 partners confirmed').waitFor({ timeout: 8000 });
  await w2.getByText('New quick job nearby!').waitFor({ timeout: 8000 });
  await w2.getByRole('button', { name: 'Accept Job' }).click();
  await w2.waitForURL(/\/w\/bookings\//);
  await c.getByText('All partners confirmed').waitFor({ timeout: 8000 });
  for (const wp of [w, w2]) {
    await wp.getByRole('button', { name: "I'm on the way" }).click();
    await wp.getByText('Enter customer Start OTP').waitFor();
  }
  await c.waitForTimeout(5500);
  ok(await c.locator('.leaflet-marker-icon').count() >= 3, 'map shows job + 2 workers');
  // OTP lockout for worker 1 (Ramesh)
  const r = card(c, 'Ramesh Yadav'), so = card(c, 'Mahesh Meena');
  await r.getByRole('button', { name: 'Show OTP' }).click();
  const otp = await otpOf(c, r);
  const bad = otp === '0000' ? '1111' : '0000';
  for (let i = 0; i < 3; i++) {
    await w.getByLabel('Digit 1').fill(bad);
    await w.getByRole('button', { name: 'Check In & Start Job' }).click();
    await w.waitForTimeout(400);
  }
  await w.getByLabel('Digit 1').fill(otp);
  await w.getByRole('button', { name: 'Check In & Start Job' }).click();
  await w.getByText(/Too many wrong tries/).waitFor();
  // a new OTP from the customer clears the lock
  await r.getByRole('button', { name: 'New OTP' }).click();
  await c.waitForTimeout(300);
  await w.getByLabel('Digit 1').fill(await otpOf(c, r));
  await w.getByRole('button', { name: 'Check In & Start Job' }).click();
  await w.getByText('Work in progress').waitFor({ timeout: 8000 });
  await so.getByRole('button', { name: 'Show OTP' }).click();
  await c.waitForTimeout(300);
  await w2.getByLabel('Digit 1').fill(await otpOf(c, so));
  await w2.getByRole('button', { name: 'Check In & Start Job' }).click();
  await w2.getByText('Work in progress').waitFor({ timeout: 8000 });
  await c.getByText('Elapsed time').waitFor();
  // extra time rejected
  await w.getByRole('button', { name: /Request Extra Time/ }).click();
  await r.getByRole('button', { name: 'Reject' }).click();
  await w.getByRole('button', { name: /Request Extra Time/ }).waitFor({ timeout: 8000 });
  // The customer knows what to pay before the work ends: 2 × (₹200 + 10%).
  await c.getByText('Pay ₹440 to your partner when the work ends').waitFor();
  // Check out both: each partner records how they were paid, then enters the end OTP.
  for (const [wp, cd, how] of [[w, r, 'Cash received'], [w2, so, 'UPI received']]) {
    await wp.getByText('Collect from the customer').waitFor();
    await wp.getByText('₹220').first().waitFor(); // ₹200 + ₹20 service fee
    const btn = cd.getByRole('button', { name: /Show OTP|New OTP/ }).first();
    await btn.click();
    await c.waitForTimeout(300);
    await wp.getByLabel('Digit 1').fill(await otpOf(c, cd));
    ok(await wp.getByRole('button', { name: 'End Work' }).isDisabled(), 'cannot end work before choosing payment');
    await wp.getByRole('radio', { name: how }).click();
    await wp.getByRole('button', { name: 'End Work' }).click();
    await wp.getByText('Work completed!').waitFor({ timeout: 8000 });
    await wp.getByText(/Payment received: ₹220 (in cash|by UPI)/).waitFor();
  }
  await c.goto(jobUrl);
  await c.getByText('Receipt').waitFor({ timeout: 8000 });
  await c.getByText('₹440').first().waitFor();
  await c.getByText('Kamvale service fee (10%)').first().waitFor();
  ok(await c.getByRole('link', { name: /^Pay ₹/ }).count() === 0, 'no separate customer payment step');
  await c.getByRole('radio', { name: '4 star' }).first().click();
  await c.getByRole('button', { name: 'Submit review' }).click();
  await c.waitForTimeout(500);
  await c.getByRole('radio', { name: '5 star' }).first().click();
  await c.getByRole('button', { name: 'Submit review' }).click();
  await c.waitForTimeout(500);
  ok(await c.getByRole('button', { name: 'Submit review' }).count() === 0, 'both workers reviewed');
  await w.getByRole('radio', { name: '5 star' }).click();
  await w.getByRole('button', { name: 'Submit review' }).click();
  await w.waitForTimeout(500);
  // complaint from job page
  await c.getByRole('button', { name: 'Raise a Complaint' }).first().click();
  await c.getByLabel('Describe the issue').fill('Test complaint');
  await c.getByRole('button', { name: 'Submit' }).click();
  await c.getByText('Complaint registered').waitFor();
  await c.keyboard.press('Escape');
  await w2.close();
});

await section('Customer search filters, profile, daily booking, accept, full flow at daily rate', async () => {
  await c.goto(B + '/c');
  await c.getByText('Kamvale Partners looking for work near you').waitFor();
  await c.locator('a[href^="/c/workers/"]').filter({ hasText: 'Ramesh Yadav' }).waitFor();
  await c.goto(B + '/c/workers');
  await c.getByText('Ramesh Yadav').waitFor();
  const before = await c.getByRole('link', { name: /per tonne/ }).count();
  await c.getByRole('button', { name: 'Filters' }).click();
  await c.getByRole('button', { name: '4.7+ ★' }).count(); // presence check is not required
  await c.getByRole('button', { name: '4.5+ ★' }).click();
  await c.waitForTimeout(400);
  const after = await c.getByRole('link', { name: /per tonne/ }).count();
  ok(after <= before && after > 0, `rating filter ${before}→${after}`);
  await c.getByRole('switch', { name: 'Available now' }).click();
  await c.getByRole('button', { name: 'Any' }).click();
  await c.getByRole('button', { name: 'Painter' }).click();
  await c.getByText('No partners within 2.5 km').waitFor({ timeout: 5000 });
  await c.getByRole('button', { name: 'Search within 5 km' }).click();
  await c.getByText('Dinesh Kumawat').waitFor({ timeout: 5000 });
  await c.getByRole('button', { name: 'Loading & Unloading' }).click();
  await c.getByRole('link', { name: /Ramesh Yadav/ }).click();
  await c.getByText('Very careful with the furniture').waitFor();
  await c.getByRole('link', { name: 'Book' }).click();
  // Loading is priced per tonne: 4 t × ₹200 + 10% service fee.
  await c.getByRole('button', { name: 'Confirm Booking' }).click();
  await c.getByText('Enter the weight in tonnes').waitFor();
  await c.getByLabel(/Weight to load/).fill('4');
  await c.getByText('₹880').waitFor();
  await c.getByText('4 tonnes × ₹200 = ₹800').waitFor();
  await c.getByLabel('One tonne more').click(); // one tap multiplies again: 5 t
  await c.getByText('5 tonnes × ₹200 = ₹1,000').waitFor();
  await c.getByLabel(/Weight to load/).fill('8');
  await c.getByText('₹1,760').waitFor();
  await c.getByLabel(/Weight to load/).fill('4');
  await c.getByText('₹880').waitFor();
  await c.getByRole('button', { name: 'Confirm Booking' }).click();
  await c.getByText(/Waiting for Ramesh/).waitFor({ timeout: 8000 });
  await w.goto(B + '/w');
  await w.getByText('New booking request!').waitFor({ timeout: 8000 });
  await w.getByRole('button', { name: 'Accept Job' }).click();
  await w.waitForURL(/\/w\/bookings\//);
  // The partner sees what they take home after the 5% commission: ₹800 − ₹40.
  await w.getByText('₹760').first().waitFor();
  await c.getByRole('button', { name: 'Show OTP' }).waitFor({ timeout: 8000 });
  // No phone numbers anywhere: they talk through in-app chat, which blocks numbers.
  ok(await c.getByRole('button', { name: /^Call/ }).count() === 0 && await w.getByRole('button', { name: /^Call/ }).count() === 0, 'no call buttons');
  await c.getByRole('button', { name: /Chat with Ramesh/ }).click();
  await c.getByLabel('Type a message').fill('Gate 2, Plot 14. Please come by 10:30');
  await c.getByRole('button', { name: 'Send' }).click();
  await c.getByText('Gate 2, Plot 14. Please come by 10:30').waitFor();
  await c.getByLabel('Type a message').fill('call me on 98765 43210');
  await c.getByRole('button', { name: 'Send' }).click();
  await c.getByText('phone numbers cannot be shared in chat').waitFor();
  await c.keyboard.press('Escape');
  await w.getByRole('button', { name: 'Chat with customer' }).click();
  await w.getByText('Gate 2, Plot 14. Please come by 10:30').waitFor({ timeout: 8000 });
  ok(await w.getByText('98765').count() === 0, 'blocked number never delivered');
  await w.keyboard.press('Escape');
  await c.getByRole('button', { name: 'Show OTP' }).click();
  const o = await otpOf(c);
  await w.getByRole('button', { name: "I'm on the way" }).click();
  await w.getByLabel('Digit 1').fill(o);
  await w.getByRole('button', { name: 'Check In & Start Job' }).click();
  await w.getByText('Work in progress').waitFor({ timeout: 8000 });
  ok(await w.getByRole('button', { name: /Request Extra Time/ }).count() === 0, 'no extra time on per-tonne jobs');
  await c.getByRole('button', { name: 'Show OTP' }).click();
  await c.waitForTimeout(300);
  await w.getByLabel('Digit 1').fill(await otpOf(c));
  await w.getByText('₹880').first().waitFor();
  await w.getByRole('radio', { name: 'Cash received' }).click();
  await w.getByRole('button', { name: 'End Work' }).click();
  await w.getByText('Payment received: ₹880 in cash').waitFor({ timeout: 8000 });
  // Recorded as paid to the partner in cash: they are credited what they collected and owe
  // Kamvale the ₹80 service fee plus their ₹40 commission.
  await c.getByText('Payment successful').waitFor({ timeout: 8000 });
  const led = (await db(c)).wallet_ledger.slice(-2).map((l) => `${l.reason}:${l.amount}`).join(',');
  ok(led === 'direct_payment:880,platform_fee_due:-120', `cash ledger ${led}`);
});

await section('Direct booking expires after timeout', async () => {
  await c.goto(B + '/c/workers?');
  await c.getByRole('link', { name: /Mahesh Meena/ }).click();
  await c.getByRole('link', { name: 'Book' }).click();
  await c.getByLabel(/Weight to load/).fill('2');
  await c.getByRole('button', { name: 'Confirm Booking' }).click();
  await c.getByText(/Waiting for Mahesh/).waitFor({ timeout: 8000 });
  await c.getByText(/5 minutes to respond/).waitFor();
  await c.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('kamvale.mockdb.v4'));
    d.bookings.filter((b) => b.status === 'requested').forEach((b) => { b.expires_at = new Date(Date.now() - 1000).toISOString(); });
    localStorage.setItem('kamvale.mockdb.v4', JSON.stringify(d));
  });
  await c.reload();
  await c.getByText('The partner did not respond in time').waitFor({ timeout: 8000 });
});

await section('Cancellations: partner limit of 2, customer charged after 2 free', async () => {
  const p = await page('priya');
  await loginAs(p, '9999900002'); // Priya
  await w.goto(B + '/w');
  const post = async (title) => {
    await p.goto(B + '/c/post');
    await p.getByLabel('Job type').selectOption({ label: 'Loading & Unloading' });
    await p.getByLabel(/^Title/).fill(title);
    await p.getByLabel(/Weight to load/).fill('1');
    await p.getByRole('button', { name: 'Fewer' }).click();
    await p.getByRole('button', { name: 'Post Request' }).click();
    await p.waitForURL(/\/c\/jobs\//);
    return p.url();
  };
  const jobs = [];
  for (const [i, left] of [[1, 2], [2, 1]]) {
    jobs.push(await post(`Cancel test ${i}`));
    await w.getByText('New quick job nearby!').waitFor({ timeout: 8000 });
    await w.getByRole('button', { name: 'Accept Job' }).click();
    await w.waitForURL(/\/w\/bookings\//);
    await w.getByRole('button', { name: new RegExp(`Cancel this job \\(${left} cancellations? left\\)`) }).click();
    await w.getByRole('button', { name: 'Yes, cancel job' }).click();
    await w.getByText('You cancelled this job').waitFor({ timeout: 8000 });
    await p.goto(jobs.at(-1));
    await p.getByText('Finding nearby partners…').waitFor({ timeout: 8000 }); // slot reopened
  }
  jobs.push(await post('Cancel test 3'));
  await w.goto(B + '/w');
  await w.getByText('New quick job nearby!').waitFor({ timeout: 8000 });
  await w.getByRole('button', { name: 'Accept Job' }).click();
  await w.waitForURL(/\/w\/bookings\//);
  await w.getByText('You have used your 2 cancellations. You must complete this job.').waitFor();
  ok(await w.getByRole('button', { name: /Cancel this job/ }).count() === 0, 'third accepted job cannot be cancelled');
  // The customer cancels all three: the first two are free, the third is charged ₹50.
  for (const [i, url] of jobs.entries()) {
    await p.goto(url);
    await p.getByRole('button', { name: 'Cancel Request' }).click();
    if (i < 2) await p.getByText(/free cancellations? left in 30 days/).waitFor();
    else await p.getByText('You have used your free cancellations. Cancelling now adds ₹50 to your next payment.').waitFor();
    await p.getByRole('dialog').getByRole('button', { name: 'Cancel Request' }).click();
    await p.waitForURL(/\/c$/);
  }
  const s = await db(p);
  const priya = s.profiles.find((x) => x.full_name === 'Priya Verma').id;
  const charges = s.wallet_ledger.filter((l) => l.user_id === priya && l.reason === 'cancellation_fee').map((l) => l.amount);
  ok(charges.length === 1 && charges[0] === -50, `one ₹50 cancellation charge (${charges})`);
  await p.close();
});

await section('Lunch reminder rings for customer and partner', async () => {
  // Seeded: Rohit's full-day mason job is in progress with Suresh. Move lunch to 2 minutes from now.
  const lunch = new Date(Date.now() + 2 * 60_000);
  const hhmm = `${String(lunch.getHours()).padStart(2, '0')}:${String(lunch.getMinutes()).padStart(2, '0')}`;
  const r = await page('rohit');
  await loginAs(r, '9999900003'); // Rohit
  // Edit from this tab and reload, so no other tab's in-memory copy overwrites the change.
  await r.evaluate((t) => {
    const d = JSON.parse(localStorage.getItem('kamvale.mockdb.v4'));
    d.app_settings[0].lunch_time = t;
    localStorage.setItem('kamvale.mockdb.v4', JSON.stringify(d));
  }, hhmm);
  await r.goto(B + '/c');
  await r.getByText('Lunch time in 5 minutes').first().waitFor({ timeout: 10000 });
  await r.getByRole('button', { name: 'OK, got it' }).click();
  const s = await db(r);
  const suresh = s.profiles.find((x) => x.full_name === 'Suresh Saini').id;
  ok(s.notifications.some((n) => n.user_id === suresh && n.title === 'Lunch time in 5 minutes'), 'partner notified too');
  await r.reload();
  await r.waitForTimeout(1500);
  ok(await r.getByRole('button', { name: 'OK, got it' }).count() === 0, 'reminder shown once');
  await r.close();
});

await section('My bookings tabs, invoice, rebook prefill, notifications', async () => {
  await c.goto(B + '/c/bookings');
  await c.getByRole('tab', { name: 'Completed' }).click();
  await c.getByText('Two worker test').waitFor();
  await c.getByRole('tab', { name: 'Cancelled' }).click();
  await c.getByText('Install ceiling fan').waitFor();
  await c.getByRole('link', { name: 'Rebook' }).first().click();
  await c.waitForURL(/rebook=|\/book/);
  await c.goto(B + '/c/bookings');
  await c.getByRole('tab', { name: 'Completed' }).click();
  await c.getByRole('link', { name: /Two worker test/ }).click();
  await c.getByText('Receipt').waitFor();
  await c.goto(B + '/c/post?rebook=' + (await db(c)).jobs.find((j) => j.title === 'Two worker test').id);
  await c.waitForTimeout(500);
  ok((await c.getByLabel(/^Title/).inputValue()) === 'Two worker test', 'rebook prefilled');
  await c.goto(B + '/c/notifications');
  await c.getByText('Partner accepted your job').first().waitFor();
  await c.getByRole('button', { name: 'Mark all read' }).click();
  await c.waitForTimeout(400);
  ok(await c.getByRole('button', { name: 'Mark all read' }).count() === 0, 'all read');
});

await section('Worker earnings, my work tabs, notifications', async () => {
  await w.goto(B + '/w/earnings');
  await w.getByText('Two worker test').first().waitFor();
  await w.goto(B + '/w/bookings');
  await w.getByRole('tab', { name: 'Completed' }).click();
  await w.getByText('Two worker test').waitFor();
  await w.goto(B + '/w/notifications');
  await w.getByText('New quick job nearby').first().waitFor();
});

await section('Admin: dashboard, requests filter/search, job detail, refund, dispute', async () => {
  await loginAs(a, '9999900000');
  await a.waitForURL(/\/admin$/);
  await a.getByText('Job demand trend').waitFor();
  await a.goto(B + '/admin/requests');
  await a.getByRole('button', { name: 'Completed' }).click();
  await a.getByLabel('Search jobs').fill('Two worker');
  await a.getByRole('link', { name: 'View' }).first().click();
  await a.getByText('Worker assignments (2/2)').waitFor();
  await a.getByRole('button', { name: 'Refund' }).first().click();
  await a.getByText('Refund recorded').waitFor();
  await a.getByRole('button', { name: 'Mark dispute' }).click();
  await a.getByLabel('Dispute note').fill('Customer disputes hours');
  await a.getByRole('button', { name: 'Create dispute' }).click();
  await a.getByText('Dispute opened').waitFor();
});

await section('Admin: workers approve / reject / suspend, rate override, ID doc', async () => {
  await a.goto(B + '/admin/workers?tab=pending');
  await a.getByText('Pappu Ram').waitFor();
  await a.getByRole('button', { name: 'Review' }).first().click();
  await a.getByRole('button', { name: 'Reject', exact: true }).click();
  await a.getByText('Add a reason').waitFor();
  await a.getByLabel(/Reason/).fill('ID unclear');
  await a.getByRole('button', { name: 'Reject', exact: true }).click();
  await a.waitForTimeout(500);
  await a.getByRole('button', { name: 'Review' }).first().click();
  await a.getByRole('button', { name: 'Approve', exact: true }).click();
  await a.waitForTimeout(500);
  await a.getByRole('button', { name: 'All', exact: true }).click();
  await a.getByLabel('Search workers').fill('Test Worker');
  await a.getByRole('button', { name: 'Manage' }).click();
  await a.getByRole('button', { name: /Aadhaar Card/ }).waitFor();
  await a.getByLabel(/Daily rate override/).fill('950');
  await a.getByRole('button', { name: 'Save', exact: true }).click();
  await a.waitForTimeout(400);
  await a.getByRole('button', { name: 'Manage' }).click();
  await a.getByLabel(/Reason/).fill('Test suspend');
  await a.getByRole('button', { name: 'Suspend', exact: true }).click();
  await a.waitForTimeout(400);
  const s = await db(a);
  const tw = s.worker_profiles.find((x) => s.profiles.find((p) => p.id === x.user_id)?.full_name === 'Test Worker');
  ok(tw.status === 'suspended' && tw.daily_rate === 950 && tw.available === false, 'worker suspended with rate');
  const pr = s.worker_profiles.find((x) => s.profiles.find((p) => p.id === x.user_id)?.full_name === 'Gopal Nath');
  ok(pr.status === 'rejected' || pr.status === 'approved', 'pending handled');
});

await section('Admin: customers, attendance, payments, complaints', async () => {
  await a.goto(B + '/admin/customers');
  await a.getByLabel('Search customers').fill('Amit');
  await a.getByText('Amit Sharma').waitFor();
  await a.goto(B + '/admin/attendance');
  await a.getByText('Check in').first().waitFor();
  await a.goto(B + '/admin/payments');
  await a.getByRole('button', { name: 'refunded' }).click();
  await a.getByText('refunded').nth(1).waitFor();
  await a.goto(B + '/admin/complaints');
  await a.getByText('Test complaint').waitFor();
  await a.getByRole('button', { name: 'Handle' }).first().click();
  await a.getByLabel('Status').selectOption('resolved');
  await a.getByLabel('Admin note').fill('Spoke to both');
  await a.getByRole('button', { name: 'Save' }).click();
  await a.waitForTimeout(500);
});

await section('Admin profile page', async () => {
  await a.getByLabel('My profile').click();
  await a.waitForURL(/admin\/profile/);
  await a.getByLabel('Full name').fill('Ops Admin');
  await a.getByRole('button', { name: 'Save' }).click();
  await a.getByText('Saved').waitFor();
});

await section('Admin: categories add/edit/deactivate, settings change reflects in quotes', async () => {
  await a.goto(B + '/admin/categories');
  await a.getByRole('button', { name: 'Add category' }).click();
  await a.getByLabel('Name', { exact: true }).fill('Carpenter');
  await a.getByLabel('Daily rate ₹').fill('1100');
  await a.getByLabel('Hourly rate ₹').fill('300');
  await a.getByRole('button', { name: 'Save', exact: true }).click();
  await a.getByText('Carpenter').waitFor();
  await a.getByRole('switch', { name: 'Carpenter active' }).click();
  await a.waitForTimeout(300);
  await a.getByLabel('Customer service fee %').fill('20');
  await a.getByRole('button', { name: 'Save settings' }).click();
  await a.getByText('Saved').waitFor();
  await c.goto(B + '/c/post');
  await c.getByLabel('Job type').selectOption({ label: 'Loading & Unloading' });
  await c.getByLabel(/Weight to load/).fill('2.5');
  await c.getByText('₹600').waitFor(); // 2.5 t × ₹200 split over 2 = 2 × 250, + 20% fee
  ok(!(await c.getByLabel('Job type').innerText()).includes('Carpenter'), 'inactive category hidden');
});

await section('Admin: reports CSV export', async () => {
  await a.goto(B + '/admin/reports');
  const [d1] = await Promise.all([a.waitForEvent('download'), a.getByRole('button', { name: 'Bookings CSV' }).click()]);
  const t1 = fs.readFileSync(await d1.path(), 'utf8');
  ok(t1.startsWith('booking_id,job_code') && t1.split('\n').length > 3, 'bookings csv');
  const [d2] = await Promise.all([a.waitForEvent('download'), a.getByRole('button', { name: 'Payments CSV' }).click()]);
  ok(fs.readFileSync(await d2.path(), 'utf8').includes('refunded'), 'payments csv');
});

await section('Logout, no Hindi anywhere, reset demo data', async () => {
  await logout(a);
  for (const [p, path] of [[c, '/c'], [c, '/c/workers'], [w, '/w'], [w, '/w/jobs'], [w, '/w/profile']]) {
    await p.goto(B + path);
    await p.waitForTimeout(1200);
    ok(!/[\u0900-\u097F]/.test(await p.locator('body').innerText()), `no Hindi on ${path}`);
  }
  await logout(w);
  await w.getByRole('button', { name: 'Reset demo data' }).click();
  const s = await db(w);
  ok(!s.jobs.some((j) => j.title === 'Two worker test'), 'reset restored seed');
});

console.log(`\nPASSED ${passes.length}`);
console.log(`FAILED ${fails.length}${fails.length ? '\n  ' + fails.join('\n  ') : ''}`);
console.log(`PAGE ERRORS ${errors.length}${errors.length ? '\n  ' + [...new Set(errors)].join('\n  ') : ''}`);
await browser.close();
process.exitCode = fails.length || errors.length ? 1 : 0;
