# Remote browser host

Drive Chrome on another machine (for example over Tailscale). Network reachability is not permission: each client needs its own credential, and that credential carries full Surf authority over the browser unless it was made with `--sites`.

## On the browser host (macOS or Linux)

```bash
surf remote authorize laptop --output ./laptop.json      # mode 0600; move it to the client securely
surf remote authorize agent --sites github.com,example.com --output ./agent.json   # only these sites and their subdomains
surf install --listen 100.101.102.103:4321
surf remote list
surf remote revoke laptop
```

A client made with `--sites` can open only those sites and use only tabs on them; the host refuses anything else with `[site_not_allowed]`, including commands that reach beyond one tab (`tab.list`, windows, history, bookmarks, the AI commands). Streams (`--stream`), frames (`frame.switch`, `frame.js`), `ai` and files on the browser host (`remote:` paths) are refused too.

## On the client

```bash
surf --remote 100.101.102.103:4321 --remote-credential ./laptop.json page.read
```

`SURF_REMOTE` and `SURF_REMOTE_CREDENTIAL` set the same thing for every command. For TLS, put a TLS-terminating reverse proxy in front of the listener and add `--remote-tls` (`SURF_REMOTE_TLS=1`); `--remote-tls-ca <pem>` (`SURF_REMOTE_TLS_CA`) replaces the system roots, and `SURF_REMOTE_TLS_SERVER_NAME` overrides the name checked.

## Files

- Paths are on the client by default (`local:./file` says so explicitly); `remote:/absolute/path` means a file on the browser host.
- Per command: one upload or AI-site input file, plus one screenshot, network export or image output. Action screenshots and `--auto-capture` files come back to client paths.
- Limits: 256 MiB per file, 512 MiB and 32 files per connection.
- Not available remotely: `record`, `video.*`, `aistudio.build`, smoke screenshot folders, folders, and several input files at once.

## Sharing locally instead

`surf install --socket-mode 660 --socket-group <group>` lets every member of that group use the local socket with full authority, so use a small dedicated group. Run `surf install` without those flags to undo it.
