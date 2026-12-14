# Security policy

peek renders files that coding agents write, including HTML that runs JavaScript, so its sandbox and its
phone server are the parts that matter most. The rules it promises are in the README's
[Security model](README.md#security-model) and, in more detail, in [DESIGN.md](DESIGN.md) sections 5 and 8.

## Reporting a vulnerability

Please report privately through GitHub:
**Security → [Report a vulnerability](https://github.com/minigold92/peek-viewer/security/advisories/new)**.
Don't open a public issue for it.

Include the peek version (`peek version`), the OS, and the smallest file or steps that show the problem. You
should hear back within a week. Fixes ship in the next release, and the advisory credits you unless you'd
rather it didn't.

## In scope

- A previewed file reading something it shouldn't: other artifacts, files outside its folder, hidden files,
  peek's own data, or anything on `localhost` and private networks.
- Getting past the phone server's checks (Tailscale owner, host, secret path, token) or reading peek from
  another site.
- Talking to the app over its local channel without the token, or as another user.
- The `peek` command or setup writing where it shouldn't.

## Known limits

These are documented trade-offs, not bugs:

- Pages can reach the public internet on the desktop, and images and media can load from it on the phone.
- The builds are unsigned.
- Anything running as your own user account can already read peek's files.
