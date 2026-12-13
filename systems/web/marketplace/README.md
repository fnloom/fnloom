# Web

Search the web and read pages from the chat. Every page it reads is kept as a hub resource, so it can be searched,
quoted and turned into context later.

## What you can ask

- "Search for the latest release notes of PostgreSQL and summarize what changed."
- "Read https://example.com/pricing and list the plans with their limits."
- "Crawl the docs site from its getting-started page and keep the pages so I can ask about them."
- "Take a screenshot of our status page."

## What it needs

- A Tavily API key for search (on its config page, or `TAVILY_API_KEY` on the machine it runs on). Reading,
  crawling and screenshots work without one.
- A headless Chrome, which it installs with itself (puppeteer), for pages built by scripts and for screenshots.

## Events

What a trigger can react to (Admin › Events turns each on or off): a crawl finished; each search and each page read,
off until an admin turns them on since agents make many; and for admins, the search service refusing (no key, the
plan or its quota) and the headless browser failing to start.

## Limits

- It reaches public addresses only, unless an admin allows private ones (your own network) on its config page.
- Each page download is capped in size and time; a crawl follows links one level deep unless asked
  for more, at most three, not a whole site.
- Pages behind a sign-in aren't read.
