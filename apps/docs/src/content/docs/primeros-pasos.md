---
title: Getting started
description: Choose the dashboard, API integration, or your own Orilla installation.
slug: getting-started
---

You can work with Orilla through the dashboard or use it as infrastructure for your product. Choose the path that fits your task.

New to the platform? Read [Why Orilla](/why-orilla/) for its operating model and [fundamentals](/fundamentals/) for the resources you will work with.

## If your team already has a workspace

You need the dashboard address and an account or an invitation from an administrator. You do not need to install the server to use the dashboard of an existing installation.

1. Open your installation's dashboard and sign in.
2. Select the correct organization and environment.
3. Upload a video or audio file and wait until it is ready.
4. Open **Share & embed** to choose how to grant access to the content.

[Continue with the dashboard guide](/dashboard-guide/).

## If you are integrating your application

You need the API URL and an environment token's credentials. Your backend uses these credentials; the browser receives only the links and playback authorizations it needs.

[Play your first video](/quickstart/) is a complete example: install the SDK from npm, import a URL, wait for processing, and embed the ready asset.

1. Install the [TypeScript SDK](/integrations/sdk/) with `npm install @orilla-video/sdk`.
2. Create or retrieve an asset from your backend.
3. Wait for processing to finish, using polling or a webhook.
4. Integrate the [player](/player/) and configure [access](/security/).

## If you will operate Orilla

For your own server, start with [Docker Compose](/deployment/). To modify the platform, follow [local development](/local-development/).

See [account and recovery](/account/) for MFA or password links, and [implementation status](/reference/status/) for checks to run in your environment.

Ask your installation administrator for access to an existing workspace.
