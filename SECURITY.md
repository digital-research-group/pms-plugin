# Security

## Reporting a vulnerability

Report it privately through this repository's **Security** tab ("Report a
vulnerability"). Do not open a public issue.

## What this plugin holds

- No keys, tokens or passwords ship with it. Signing in to the MCP server stores your own
  token in Claude Code; the plugin only names the server's public address.
- An optional hook key, if you add one, is kept in your system keychain and nowhere else. On a machine several accounts share, each account's key has its own keychain entry. In a cloud session it comes from the `PMS_HOOK_KEY` secret instead, and is sent only to the host named in `PMS_HOOK_KEY_HOST`.
  The server lets it call only `heartbeat`, `my_claims`, `next_work` and
  `list_notifications`, and only those the connection itself holds: it can renew task
  leases and read the agent's own claims and inbox, and it cannot claim, release or write
  a card. A heartbeat names card keys and never a claim token. A claim token (the
  right to write one card) is never kept by the hooks: not in their state files, not in
  `.pm-sync/outbox.jsonl`, and not in any call they make. The
  heartbeat hook sends it only to the board address, over https (http on localhost
  only), and only in a repository whose config git confirms is your own untracked file.
- Access is decided by the server: your connection's role and granted tools in the
  Project Management System. Installing the plugin grants nothing.

## What it runs

The pm-sync hooks run on every installer's machine, in every repository, so changes to
`main` are protected: pull requests with passing CI only, no force pushes, no deletion.
In a repository that has not opted in, the hooks print nothing and write nothing. A
config is read only when git confirms it is untracked, so a cloned repository cannot switch
the hooks on or inject text, and the log path cannot point inside `.git`.
