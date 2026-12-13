---
title: Implementation and validation
description: Check a standalone Orilla installation and identify what still needs validation in your environment.
slug: reference/status
---

## Check your installation

Run `./orilla status` in your checkout. Then sign in, upload a short test video, wait for processing to finish and start playback. Test a restricted link in a separate browser session. Restart the stack and confirm that the video and your access rules persist.

Developers can run `pnpm verify:standalone` with the prerequisites in `CONTRIBUTING.md`. This creates a disposable test installation. The dashboard and API run independently of the optional landing page and documentation.

## Validate your environment

- Check both the platform origin and the signed upload origin through your reverse proxy. Verify CORS, media ranges and private access after revocation at each cache layer.
- Measure upload, encoding and storage capacity with representative media. Configure quotas, monitor workers and practice restoring a backup into an empty environment.
- Test recovery email, MFA and incident delivery with your configured providers. Relay acceptance alone cannot establish inbox delivery.
- Check playback on your audience's devices and browsers, including assistive technology and native HLS where applicable.
- Build client packages from the same source as the server when testing unpublished changes.

See [formats and limits](/reference/limits/) and [deployment](/deployment/) for details.
