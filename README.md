# Volunteer desk

Event and volunteer management for organizers: posts, shifts, applications, live staffing status, alerts, self check-in by QR code and a full history.

## Run

Needs Node 24 or newer.

    npm install
    npm run demo     # invented live event, stored in data/demo.db
    npm run demo:phone  # the same, also open to phones on your network
    npm start        # your real, empty installation, stored in data/app.db
    npm test
    npm run test:e2e      # browser tests (Playwright), in e2e/
    npm run test:e2e:ui   # the same, step by step with screenshots, to watch them run

Open http://localhost:3000. The demo has ready accounts for organizers and volunteers: see [DEMO-ACCOUNTS.md](DEMO-ACCOUNTS.md). With `npm start` the first visit asks you to create the first organizer account.

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` | 3000 | Port |
| `HOST` | 127.0.0.1 | Set to `0.0.0.0` to accept other devices. Create the first account before doing so. |
| `DB` | data/app.db | Database file. Back this file up. |
| `TRUST_PROXY` | | Set to `1` only behind a host's proxy, so limits count visitors and not the proxy. |
| `PUBLIC_URL` | | Address to put in QR codes and links when you open the app on localhost. With `HOST=0.0.0.0` this computer's network address is used by itself. |

Phones need to reach the server, and the in-app camera scanner only works over https (a browser rule). Put the app behind an https proxy that passes `Host` and sets `X-Forwarded-Proto`. QR codes and shared links use the address the page was opened with, or the one above on localhost. A code that says localhost cannot be opened on a phone.

## Put it online

**Vercel.** The repository is ready (`vercel.json`). It keeps no files, so the data lives in a Turso database:

1. In Vercel import this repository, or open the project you already have.
2. Open **Storage**, add **Turso** and connect it to the project. This sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` by itself.
3. Open **Deployments** and redeploy the newest one. The first visit fills the empty database with the demo.

Everyone who can read this repository knows the demo passwords, so never enter real people next to them. For a real event set `DEMO=0` before the first visit, with an empty database, and create the first organizer account right away, because the first visitor can.

Open pages ask for changes every 5 seconds there instead of getting them at once. Every request brings the copy that answers it up to date first, and a change is only saved if nobody else saved in between (`cloud.js`).

**Any host with a lasting server and disk.** `npm start` with `DB` on that disk, `HOST=0.0.0.0` and `TRUST_PROXY=1`. `render.yaml` starts the demo on [Render](https://render.com); its free plan loses all changes when it sleeps.

## Two roles

| | Organizer | Volunteer |
| --- | --- | --- |
| Signs in with | Email and password | Email and password, or a personal link |
| Events, posts, shifts, approvals, check-in, history | Yes | No |
| Calendar | Everything, with all names | Everything, teammates by first name and initial |
| Shifts | Assign, move, replace anyone | Take a free spot, give up their own before it starts |
| Replacement | Replace anyone at any time | Ask for one, or take over from someone who asked |
| Contact details and notes | Yes | Only their own name |

The server enforces this: volunteers never get an organizer session, and every volunteer request is limited to the person who owns the personal link. Whoever asked for a replacement stays responsible until someone takes over. Organizers can switch off "Volunteers can choose their own shifts" per event (Edit event), and write the information volunteers see there. If a personal link leaks or a password is forgotten, use New link on the volunteer.

## Attendance runs by itself

| When | What happens |
| --- | --- |
| A volunteer arrives | They scan the code at their post themselves, with Check in on their page or with the phone's own camera. That one scan finds their shift and checks them in. At the wrong post it tells them where to go. Check-in opens one hour before a shift. Organizers find each code by opening the post on the dashboard, to show or print. |
| They do not arrive | Ten minutes after the start they are marked late on the dashboard, with a Replace button and their phone number. |
| They leave early | Schedule, open the shift, Remove. The spot opens again. If they come back, an organizer presses Put back. Scanning the code again does not overrule an organizer. |
| The shift ends | Everyone still there is checked out at the scheduled end and their hours are recorded. If their next shift starts within 15 minutes, they are checked in there without a second scan. Whoever never checked in is shown as "Did not check in". |
| It runs longer | Schedule, open the shift, Runs longer. Check-out moves along, also for up to an hour after the end. |

A phone without battery: open the post on the dashboard (or the shift in the Schedule), the three dots next to the name, Check in by hand.

**About the check-in codes.** Every post has its own. It says where someone is, and the personal link remembered on their phone says who they are. On a new phone they sign in once. Volunteers only get a code by scanning it, but it can be photographed: if someone checks in without being there, press Remove next to their name, and New codes makes every earlier print or photo useless, for all posts.

The dashboard fits about one screen: the posts, and next to them one list at a time, Now or Next (on a phone and a tablet the posts are the third tab). **Now** lists what needs attention now, and the post cards show who is here. **Next** shows what is planned and where people are missing. A shift that is short is never an alarm: it says Waiting, then Filling up from the first check-in, then Running. Red is kept for people asking for help: an urgent alert during a shift, or a reported problem marked "Needs help now".

## Stars, places, badges and XP

A quiet second layer for volunteers; it never affects planning. Rules live in `shared/rewards.js`.

- **What counts:** a shift where the person checked in and stayed at least half of it. Check-out is automatic. Accepting a shift, or repeated scans, earn nothing.
- **XP:** 50 per shift (up to 2 a day), 100 per completed event, 50 more for the first event, 30 once per event for the team challenge (everyone needed on a shift of two or more came). Five levels, at 0, 150, 500, 1200 and 2500 XP.
- **No double or lost XP:** only verified shifts are stored; XP, badges and places are calculated from them. Correcting attendance corrects the XP. Deleting a shift or event later takes nothing away.
- **Corrections:** open an ended shift and use Was here, or Was not here under the three dots.
- **Stars:** after a finished shift an organizer gives 1 to 5 stars (Volunteers > To rate, or in the shift). Volunteers see averages, not who rated.
- **Places:** points are the hours of each shift times its stars; a shift without stars counts as 3, and a third shift on one day adds no points. Per event and over all events.
- **Team page:** lists every approved volunteer by first name and initial. Who turns off Show my place appears by name only.

Badges count across events by email address. To add one, add a line to `BADGES`.

## When something comes up

A volunteer who suddenly cannot come or has to leave presses "Something came up" on their shift. If they phone instead, an organizer opens the shift on the Schedule and presses Remove: no reason needed, and the spot opens at once.

- Their spot opens at once. Someone already at work is checked out. Nothing counts against them.
- Organizers see the alert first on the dashboard, with the reason and a Find people button, and a pop-up on whatever page they have open. It is red when the shift is under way, and a warning when it is still ahead.
- Approved volunteers who are free see "needs someone now" with an I can go button on Account and Calendar, and the shift is marked Urgent in the calendar. They never see the reason.
- The alert clears by itself once the spot is filled or the shift ends. Undo next to the person takes back an alert raised by mistake.
- Within 2 hours of the start, or once the shift has begun, a quiet "I can't come" is no longer possible: the volunteer has to raise the alert, so a gap never goes unnoticed.

## Automatic filling

Each event can fill open spots by itself. Under Edit event, Automatic filling, choose:

- **Off**: you fill gaps yourself.
- **Suggest changes for me to approve**: the dashboard shows the best volunteer for every open spot, with the reasons. Approve it, or press Another option for the next best.
- **Fill urgent gaps by itself, suggest the rest**: gaps under way or starting within 2 hours are filled at once and you are told. Later gaps wait for your approval.

Someone more than 30 minutes late to a shift under way counts as a spot to fill too: they are replaced, and Undo restores them if they still turn up. When nobody is free, it proposes swaps: someone planned for a later shift moves over and a free volunteer takes their place. Placed volunteers confirm in their app or say they can't, and then the next best is found. How the algorithm works, and why it is built as a constraint programming search, is in [docs/automatic-filling.md](docs/automatic-filling.md).

## Reporting a problem

Volunteers press Report a problem on their Account page, organizers the same button under Now on the dashboard. They choose a kind (injury or first aid, safety risk, supplies running out, something broken, lost person or item, something else), the post, a short description, and whether it needs help now.

- It appears under Now on the dashboard at once, with a pop-up for the organizers on any page. "Needs help now" is red and comes first, next to urgent staffing alerts.
- An organizer presses I'm on it, then Solved with a note of what was done. The reporter follows each step under Problems you reported, including the note.
- Solved problems leave the dashboard and stay in History under Problems. Volunteers only ever see their own reports.

## How the status colours work

Rules live in `shared/rules.js`, used by both the server and the browser.

| | Before the shift | From 10 minutes after it starts |
| --- | --- | --- |
| Green | Every spot filled | Everyone needed is checked in |
| Yellow | Some gaps, at least half filled | At least half are here |
| Red | Under half filled, or any gap within 2 hours of the start | Under half are here |

A post takes the colour of its worst current or upcoming shift. Alerts are calculated from the same data, so they disappear when the problem is solved.

## Importing volunteers

Volunteers > Import a list reads CSV files from Google Forms, Sheets or Excel and shows what will happen before saving. Rows without a valid email are skipped. People already in the event, by email or by name and phone, are left unchanged.

- **Columns** are recognised from their names in Romanian, English and Russian, and from what the cells hold, including separate first and last names (`shared/csv.js`). With an AI key, the AI is asked about the rest. It gets only the names of the columns, and you can change every choice.
- **The same person twice** becomes one: the same email, or the same phone number (with or without a country code) and the same name. The newest row wins, empty fields are filled from the earlier ones, and another email or phone goes to the notes.
- **Please check** shows what is doubtful: emails with a likely typing mistake and one phone number with two names. Nothing there changes until you accept it (`shared/clean.js`).

**Clean up.** Invite → Remove imported takes away the volunteers that came from files. Anyone with a login, with shifts, who confirmed their details or was added by hand stays.

**Shifts** can be imported too: Dashboard or Schedule → Import shifts. One row per shift with a day ("Sâmbătă", "15.05.2027"), start, end (or one column such as "8-12"), post and how many people (`shared/shifts.js`). New posts are added by themselves, shifts already in the schedule are skipped, and the event can be made longer when a shift ends after it. When the list has days the event does not have, the app offers to move the event there (if nothing is planned yet) or to add those days. A shift has one number of places, so when the file has a minimum and a maximum you choose which one to use. Import the shifts before the volunteers, so their preferred posts are recognised.

**Availability written in people's own words** ("sâmbătă 12-16", "dimineața", "nu pot sâmbătă", "depinde", in Romanian, English or Russian) is read by rules first (`shared/when.js`): free, at once and without a key, for everything they fully understand. They follow two ideas: find the pieces and then work out what they mean, from [Recognizers-Text](https://github.com/microsoft/Recognizers-Text), and mark guesses, from [Duckling](https://github.com/facebook/duckling). Their examples are in `test/when.test.js`: add a new way of writing there first.

What the rules do not understand, or could only guess, is read by AI when the server has a key. So is every answer when you wrote notes for the AI, or when the question asks when people can not come. With `GEMINI_API_KEY` ([create one here](https://aistudio.google.com/apikey)) it is read by Gemini 3.5 Flash Lite; `GEMINI_MODEL` chooses another Gemini model. On Google's free plan, what is sent may be used to improve their products; on the paid plan it is not. Without that key, `ANTHROPIC_API_KEY` uses Claude Opus 5.5 at medium effort. Without both, `OPENROUTER_API_KEY` uses a model through [OpenRouter](https://openrouter.ai): `nvidia/nemotron-3.5-super-vl:free` by default, which is free but slower and rate-limited, and free models there may keep what they are sent. Set `OPENROUTER_MODEL` to choose another, for example `anthropic/claude-haiku-5.5`. Locally, copy `.env.example` to `.env` and put the key there: `npm start` and `npm run demo` read it. In Render or Vercel, add it to the project's environment variables and deploy again. The import preview shows what was understood for each different answer:
- **Read:** the time slots are used for scheduling.
- **Read with a guess:** the slots are used, but the app asks before scheduling that person until they confirm. Automatic filling leaves them out until then.
- **Needs a look:** their words are kept and the app asks before scheduling them, as without a key.

**Help the AI understand this list**, in the import window, is for notes such as "S1 is Saturday 8 to 12" or "morning means 9 to 13". They win over the general rules, are kept with the event, and **Read again** uses them straight away. The AI also gets the column's name (the form's question), the event's days and hours, and its shift times, so "first shift" or a plain "Saturday" under "When can you not come?" can be understood.

Only the availability texts and that context are sent, a few texts at a time, with phone numbers and emails removed: never the name, email or phone columns. Answers are checked before they are used (event days only, hours that make sense, inside the event) and kept in the database per text, so importing the same text again costs nothing. A person can have several slots ("Saturday 8–12, Sunday 8–12"), and only those count as free. Times you set by hand replace them. Without a key, only the rules read, and the rest stays in their own words.

After an import, **Download invitation list** gives a CSV with each person's personal link and a ready message, plus a WhatsApp link when the phone number has a country code. The app does not send messages itself. The same list, for everyone who has not confirmed yet, is under Invite > Invitation links. **Undo this import** removes everyone it added, except people who already have shifts or confirmed.

Imported volunteers need no account. Their personal link opens a short check first: what they wrote, the times that were understood, which they can correct, and their phone number. They agree to how the organizers use their details, or say they do not want to volunteer, which declines them. After that the link is their volunteer page, as for everyone else.

### Reading availability from the command line

`scripts/parse-availability.js` does the same reading on a CSV file, without the app:

```
ant auth login        # or set GEMINI_API_KEY or ANTHROPIC_API_KEY
npm run availability -- signups.csv --days 2027-05-15..2027-05-16 --hours 8-22 --dry-run   # shows what would be sent
npm run availability -- signups.csv --days 2027-05-15..2027-05-16 --hours 8-22
```

It writes `signups.parsed.csv`, which is every row plus its status (`ok`, `assumed` or `needs_review`), its slots, and its earliest and latest time. It also writes `signups.review.csv`, the texts a coordinator should check. The answers are cached per text in `signups.availability-cache.json`. The model, the prompt and the words for morning, afternoon and evening (`PARTS_OF_DAY`) are in `availability.js`, shared with the app. These files hold volunteers' data, so git ignores them.

## Layout

- `server.js` API, sign-in, live updates. `db.js` schema and queries. `availability.js` reading free-text availability with Gemini, Claude or OpenRouter.
- `shared/rules.js` status, alerts, scheduling conflicts, candidate ranking.
- `public/style.css` look and feel; rules in `design-system/MASTER.md`. Light by default; dark is in the account menu.
- `public/app.js` organizer app. `public/volunteer.js` application form and volunteer app. `public/calendar.js` the calendar both use. `public/rewards.js` how badges and progress look.

## Deliberately left out

Chat, analytics and roles beyond these two. AI is used only to read availability on import, and only with a key. Every organizer account can manage every event. The app does not send email: organizers share personal links themselves.
