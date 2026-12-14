# Licenses and dependency inventory

## Orilla source

These terms cover original work included in the Orilla Core source distribution. They do not cover private operational records, unpublished research, separate services or third-party material.

| Component | License |
| --- | --- |
| Core server, dashboard, worker, in-repository documentation, scripts and tests outside the exceptions below | [GNU Affero General Public License version 3 only](../LICENSE) (AGPL-3.0-only) |
| TypeScript SDK | [MIT](../packages/sdk/LICENSE) |
| React player and HTML element | [MIT](../packages/player/LICENSE) |
| Next.js example | [MIT](../examples/next/LICENSE) |
| Payload CMS integration | [MIT](../integrations/payload/LICENSE) |

The [website](https://github.com/orilla-video/site) and [published guides](https://github.com/orilla-video/docs) maintain their own license files and asset notices.

The MIT license applies to each listed directory, including its own tests and documentation. The [Orilla name, logos and brand artwork](../TRADEMARKS.md) are reserved separately. Third-party works retain their own terms.

For each release, retain the matching source, license texts, installation instructions and build inputs. Review sections 4–6 and 13 of the [Core license](../LICENSE) before distribution or network deployment. When running a modified version that supports remote interaction, offer those users a prominent, free way to obtain the corresponding source of that version. Test the offer from a user account against the exact build.

## Third-party work and assets

| Component | Evidence to preserve | Review before distribution |
| --- | --- | --- |
| Compatibility contracts and analytics aliases | [Mux notice](../packages/data/licenses/mux-embed-LICENSE) and [alias attribution](../packages/data/src/mux-aliases.ts) from mux-embed 5.18.2 | Review source provenance and permission for derived material and examples. |
| Manrope | [SIL OFL 1.1](../apps/web/public/fonts/Manrope-LICENSE.txt) and the font package's notices | Check the dashboard font and its notice against the installed package on every font upgrade. |
| Flower video and poster | [Media provenance](../tests/fixtures/media/SOURCES.md) records the MDN CC0 source and derived frame | Check provenance before redistribution. Other media used during verification is generated locally or referenced as test input. |
| Orilla Core in 45 seconds | [Recording and NASA media credits](product-demo.md#media-credits) | The silent demo and poster show publicly available NASA footage in a local installation. The Orilla trademark policy applies. |
| Walkthroughs and animated previews | [Dashboard](demo.md), [course](course.md) and [Behind Play](overview.md) describe the recordings in `docs/media/` | These local screen captures include original landscape animations, a sample course and original music. The dashboard video also uses the CC0 flower clip described above. The trademark policy applies to the Orilla graphics. |

## Code delivered to browsers and servers

The [package inventory](dependencies.tsv) records name, version and declared license from a frozen Linux x64 workspace installation. It includes Core development tooling. To review the current graph, run `pnpm licenses list --recursive` and repeat with `--prod`. Other platforms can resolve different optional binaries. The [Next example lockfile](../examples/next/package-lock.json) and [Payload integration lockfile](../integrations/payload/package-lock.json) record separate dependency inventories. Review their exact platform selections and bundled files before distribution. In particular, check attribution for caniuse-lite data and review libvips binaries. The Payload lockfile omits license metadata for busboy 1.6.0 and streamsearch 1.1.0. Both installed packages include MIT text with Brian White’s copyright notice. Preserve their respective `LICENSE` files and recheck on updates.

- The SDK declares saxes and uses its transitive xmlchars dependency. Keep their ISC and MIT notices respectively.
- The player build assembles `dist/player/THIRD_PARTY_NOTICES.txt` from installed dependencies, including Video.js, React, React DOM and mux-embed. Run `pnpm build:player` and `pnpm check:player` before reviewing a player archive.
- Check the actual browser bundles for embedded code and notices, including Uppy, React and Video.js. Compare with the server and tooling graphs, including the AWS SDK, PostgreSQL clients and Lightning CSS. Review every distributed artifact for missing notices and source requirements.

## Container and codec review

Treat images as separate distribution artifacts. Before publishing any image, include the applicable Core license, trademark policy, notices for bundled browser and server code, and a verified path to the corresponding source. The source archive and npm checks alone do not verify the contents of a final container.

Use the exact digests in the [Dockerfile](../Dockerfile), [production Compose file](../compose.production.yml) and [optional metrics overlay](../compose.observability.yml). Include Node, Debian, Nginx, Alpine, SeaweedFS, PostgreSQL and optional Prometheus. Inventory the actual OS packages and image layers on each target architecture and retain their notices.

The app image installs Debian FFmpeg and FFprobe. Processing calls libx264 for H.264 and uses AAC audio. Inspect `ffmpeg -version`, `ffmpeg -buildconf`, `ffmpeg -L` and the image's package copyright files. Review the enabled libraries, source obligations and applicable codec permissions before distributing an image or offering a service. This source inventory cannot establish rights for an arbitrary binary build.
