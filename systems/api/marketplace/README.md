# API

Web API requests kept as fns: the chat writes a request to a service once, tries it, and saves it to call again.
Each service is a record with its base URL and how it signs in; people sign in per service.

## What you can ask

- "Set up the Linear API and make a fn that lists my open issues."
- "Change my open-issues fn to give each issue's assignee too." (saved as a new version of the same fn)
- "What can the payments API do? Show its operations."
- "Try a GET on /status of the inventory service."

## What it needs

- The services, added on its page, each with a base URL and, when it needs one, an OpenAPI document and a sign-in
  (each person enters their own key or token).

## Events

What a hook can react to (Admin › Events turns each on or off): an api fn saved; make_api giving up without one; a request the service answered
with an error, refused the sign-in for (once an hour), or asked to slow down (429); a request refused before it was
sent; and a person without a credential for the service. Services themselves are records, so adding, changing and
removing one are the hub's record events.

## Limits

- Requests go only to the services added on its page or from the chat. A service the chat adds is seen only by the
  person whose chat added it, until an admin shares it. A test request is a GET or HEAD and saves nothing.
- Credentials are sent from the vault and never shown in results.
