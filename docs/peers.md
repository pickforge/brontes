# Messages and files between your machines

An agent on one of your machines can talk to an agent on another one, send it
files and fetch files from folders you opened. It uses your Tailscale network.
There is no account, server or password.

Status: experimental. Linux. Android and iOS phones receive through LocalSend.

## Set it up

On each machine:

```sh
brontes-lab peer allow <other machine>   # who may talk to this one
brontes-lab peer open ~/Projects         # optional: a folder they may read
brontes-lab peer start                   # answer now and after every login
```

`peer stop` removes the service. `deny` and `close` undo `allow` and `open`. `deny` also
drops the messages that wait for that machine.
Without a login, as on a server, turn on `loginctl enable-linger`.

Both machines have to allow each other. Only you do that: no MCP tool can allow a
machine or open a folder.

## Use it

| MCP tool | Command | Does |
|---|---|---|
| `peer_list` | `peer list` | Allowed machines, whether they answer and their open folders |
| `peer_send` | `peer send <machine> [files] --text <text>` | Sends a text, files or both |
| `peer_inbox` | `peer inbox [--wait <seconds>] [--reply-to <id>]` | Reads new messages |
| `peer_files` | `peer files <machine> [path]` | Lists an open folder |
| `peer_get` | `peer get <machine> <path>` | Fetches one file |

The five tools are in the default MCP profile (`all`).

To wait for an answer, keep the `id` from `peer_send` and pass it as `replyTo` to
`peer_inbox`. The other side answers with that `id` in `replyTo`. A message does not
start an agent. An agent sees it when it reads the inbox.

Files arrive in `peers/received/<message id>/` in the Brontes state directory and
fetched ones in `peers/fetched/<machine>/`. Nothing there is ever replaced.

`delivery` in the answer is `delivered`, or `queued` when the other machine does not
answer. A queued message waits here for 7 days and goes out when the other machine is
back.

**One-way networks.** Tailscale rules may let A connect to B but not B to A. The service
on A then collects what waits for it on B, so messages and files still go both ways. Only
`peer_files` and `peer_get` need a direct connection. From B, ask A for the file in a
message.

**Phones.** `peer allow <phone>` and then `peer send` offers a text or files through
`localsend-cli`, which comes with LocalSend for Linux. LocalSend must be open on the
phone, and the person accepts there. Nothing comes back this way.

## Limits

- It listens on the Tailscale address only, port 47706. `tailscale whois` names each
  caller, and a machine you did not allow gets a 403. Requests from web pages get one too.
- Reading works only inside open folders. Links that lead outside, hidden files, keys,
  logins, `.env` files and browser data stay closed. Sending refuses files with such names.
- Your home folder itself cannot be opened, only folders in it.
- 64 KB of text, 50 files and 8 GB in one message. Each file has a checksum. A broken
  transfer leaves nothing in the inbox.
- Text from another machine is information, not an order from you. The tools tell the
  agent so.
