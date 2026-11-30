# polyant-hubspot-plugin

HubSpot CRM tools for [Polyant](https://github.com/polyant-ai/polyant), packaged as a
plugin so that a deployment that does not use HubSpot does not carry them. The plugin
is also installable from the Polyant marketplace.

## Tools

The plugin namespace is `hubspot`, so the engine registers each tool as
`hubspot:<name>`. The model sees the same name with `__` in place of the colon, for
example `hubspot__contact`.

| Tool | What it does |
| --- | --- |
| `hubspot:contact` | create, update, search contacts (including custom properties) |
| `hubspot:deal` | create, update, search deals |
| `hubspot:ticket` | create, update, get, search tickets |
| `hubspot:note` | create, update, search note engagements |
| `hubspot:meeting` | create, get, update meeting engagements |
| `hubspot:createTask` | create a task engagement |
| `hubspot:task` | search a contact's open tasks, mark a task as done |
| `hubspot:sendEmail` | send a one-to-one email through HubSpot |
| `hubspot:getCompany` | look a company up by name or domain |
| `hubspot:file` | upload a generated file to HubSpot Files, or find the PDF attached to a contact |

## Requirements

- Polyant engine 1.3.5 or later (`plugin.json` declares `"engine": ">=1.3.5"`). The
  tool schemas are written with Zod 4, which an engine image converts with its own
  plugin SDK: older engines ship SDK 1.11 or earlier, which turns them into empty schemas.
- Plugin SDK `@polyant-ai/plugin-sdk` v1.12.0, installed as a git dependency from
  `github.com/polyant-ai/polyant-sdk` when the plugin is built.
- A HubSpot Service Key whose token carries the scopes listed below. Super admins and
  users with Developer tools access create it in HubSpot under Development → Keys →
  Service keys. The token of an existing legacy private app also works: the plugin
  sends either one as a Bearer token.

The plugin needs no system packages, so `plugin.json` declares no `system` block.

## Scopes

Grant the key the scopes for the objects the agent works with:

| Scope | Used for |
| --- | --- |
| `crm.objects.contacts.read` | contact search and phone lookup, notes, meetings |
| `crm.objects.contacts.write` | creating and updating contacts, notes, meetings, tasks, emails |
| `crm.objects.owners.read` | owner names in contact search, owner lookup by email in tasks |
| `crm.objects.deals.read`, `crm.objects.deals.write` | `hubspot:deal` and note-to-deal associations |
| `crm.objects.companies.read`, `crm.objects.companies.write` | `hubspot:getCompany` and associations with companies |
| `tickets` | `hubspot:ticket` and note-to-ticket associations |
| `files` | `hubspot:file` |

When HubSpot refuses a request with 401 or 403, the tool says so. A phone lookup returns
an error that names the status. A failed association, or a lookup that only enriches
the result (record URLs, owner names, note associations), adds an entry to `warnings`.

## Secret

Every tool declares one secret, `hubspot_api_key`: the Service Key token, or the token
of an existing private app. Set it in the agent's secrets in the admin panel, which
shows its label and description in the reader's language. The engine hands a tool
only the secrets it declared, and the plugin sees nothing beyond what the token allows.

## Installing on an OSS engine image

The engine image bakes plugins in at build time. `Dockerfile.engine` copies every
directory under `packages/engine/src/plugins/` that contains a `plugin.json`, installs
its dependencies, and compiles its TypeScript. To add this plugin, clone it there
before building the image, from the root of the Polyant repository:

```bash
git clone --depth 1 --branch v1.1.1 \
  https://github.com/polyant-ai/polyant-hubspot-plugin.git \
  packages/engine/src/plugins/hubspot
docker build -f Dockerfile.engine -t polyant-engine .
```

The directory is ignored by git in the Polyant repository, so the clone does not
dirty its working tree. After the engine boots, enable the `hubspot:*` tools on the
agents that should use them. See the Polyant `docs/plugins.md` for the plugin contract.

## File handoff

`hubspot:file` with `action: "upload"` does not take bytes. It takes a `fileHandle`
minted by whichever tool produced the file, for example `extra:markdownToPdf`, through
`ctx.artifacts`, the engine's short-lived store. Each handle is bound to the
conversation that produced it and one `take` consumes it, so two plugins exchange a
file without importing each other and without the bytes passing through the model.

## Development

```bash
npm ci
npm test
npm run typecheck
```

## License

AGPL-3.0-or-later. See [LICENSE](LICENSE).
