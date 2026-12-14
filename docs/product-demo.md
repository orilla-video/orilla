# From an MP4 to a player on your website

[Watch the 45-second Orilla Core demo](media/orilla-product-demo-45s.mp4?raw=true) · 1080p · silent · English interface

| Time | Action |
| --- | --- |
| 0:00 | In **Video library**, choose **Upload video**. |
| 0:04 | Enter a title and select the MP4. The transfer starts as soon as you select the file. |
| 0:12 | Wait for **Ready**. The recording shortens the encoding wait. This file produced 360p, 480p, 720p and 1080p HLS renditions. |
| 0:16 | Press play, open **Settings** and select **1080p** under **Quality**. |
| 0:24 | Open **Share and embed**, then **Configure iframe**. The recording cuts to an existing public link. Use **Copy iframe** and paste the HTML into your page. |
| 0:30 | Play the embedded video in a separate browser session. Night Atlas is a local example page. |
| 0:35 | Open **View analytics for this video**. The two test sessions recorded 16.7 seconds of playing time. |

To try it yourself, [start Orilla locally](../README.md#run-locally). Enable playback analytics before testing the embed. Library previews do not count. Allow a minute after playback for the history to update.

The example uses a public link on a disposable installation. Generate your own iframe and only use a public link for content you intend to share with anyone who has the URL. For restricted video, see [signed playback](overview.md#a-preview-and-a-private-video-solve-different-problems).

## Media credits

The demo and its poster are from a local Orilla Core installation. The library uses excerpts from NASA's Scientific Visualization Studio. The original sources are [public domain unless otherwise noted](https://svs.gsfc.nasa.gov/help/). The recordings are silent.

- [Aurora from the International Space Station](https://svs.gsfc.nasa.gov/31375/) — Earth Science and Remote Sensing Unit, NASA Johnson Space Center. Video editor Marit Jentoft-Nilsen. Excerpt with adjusted gamma and saturation.
- [From the Moon to the Earth](https://svs.gsfc.nasa.gov/5039/) — NASA’s Scientific Visualization Studio, Ernie Wright and David Ladd. Blue Marble data courtesy of Reto Stockli (NASA/GSFC).
- [SDO Video Toolkit](https://svs.gsfc.nasa.gov/14126/) — NASA’s Goddard Space Flight Center, Scott Wiessinger and Tom Bridgman.

NASA does not endorse Orilla. The Orilla marks remain reserved.
