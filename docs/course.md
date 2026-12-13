# One video, two embeds for an online course

[Download the 48-second recording](media/orilla-course.mp4?raw=true)

Fieldwork is a local sample course page. It provides the lesson layout and quiz. Orilla serves both videos from a single upload and reports playback to the instructor. The preview and lesson ran in a separate browser context without an Orilla dashboard session.

## Watch the lesson

| Time | What happens |
| --- | --- |
| 0:00 | A visitor sees a muted six-second preview on the course page. |
| 0:05 | The visitor selects **Start lesson** and plays the full 18-second animation. |
| 0:17 | The student identifies which layer moves faster and the course gives feedback. |
| 0:24 | The instructor copies the full lesson iframe from **Share and embed** in Orilla. |
| 0:29 | The instructor selects the first six seconds, enables muted autoplay and looping, and copies the second iframe. |
| 0:39 | The instructor opens analytics for the video. The two plays in this local test added up to 23.7 seconds of playback. |

## Try it with your own video

1. [Run Orilla](../README.md#run-locally) and [upload a video](demo.md). For this example, choose material you intend to share in full.
2. Open **Share and embed** and select **Configure iframe**. Create a public link and select **Copy iframe**. Paste the code into the lesson page.
3. On the same video, select **Share a segment**. Enter the start and end times and select **Apply clip**. Check the actual segment shown by Orilla, since the boundaries follow the stream segments.
4. Choose **Autoplay**, **Start muted** and **Loop video**. Copy this iframe to the course overview. The clip uses the original upload.
5. With [playback analytics](https://orilla-docs.orbicloud.app/analytics/) enabled, play both embeds and select **View analytics for this video**. Allow the playback history to update. Viewing the video inside the library does not count toward that history.

**Access matters.** Both embeds in this demo use the same public playback ID on a loopback installation. Anyone with that public link can remove the time limits and watch the full video. For restricted lessons, authorize each viewer on your server and issue short-lived playback links. Keep signing keys and API credentials on the server.

The course, landscape animation and music were created for this demonstration. The dashboard footage is condensed. The quiz runs in the sample course page and reports no scores to Orilla.
