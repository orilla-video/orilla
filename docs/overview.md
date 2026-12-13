# Behind Play

[Watch the film](media/orilla-overview.mp4?raw=true) · 1 minute 24 seconds · English on-screen text and original instrumental music

Fieldwork needs two players for an animation course. A visitor sees a short preview. A student starts the full lesson and answers a question about moving scenery. The course team has one MP4 and wants to keep the video on its own infrastructure.

Orilla Core handles the upload, encoding, playback and viewing data. The team can use the dashboard or call the API from its own server. Fieldwork is a sample website created for the film. It supplies the course layout, the question and the feedback.

## Follow the file

| Time | What happens |
| --- | --- |
| 0:00 | A learner presses Play. Which moves faster across the screen, the distant ridge or the nearby pines? |
| 0:03 | The film introduces Orilla Core, a self-hosted video platform for websites and apps. |
| 0:09 | The instructor uploads an 18-second MP4 called “Depth with parallax”. Orilla prepares the stream. The wait is shortened. |
| 0:18 | Three synchronized extracts show the actual 360p, 480p and 720p streams for this upload. An adaptive HLS player can switch between them as network conditions change. |
| 0:24 | In **Share and embed**, the instructor copies the full lesson iframe, selects seconds 0–6 and copies a muted, looping preview. |
| 0:36 | The preview plays on the course page in a separate browser session. The visitor selects **Start lesson**. |
| 0:42 | A separate test with the [TypeScript SDK](../packages/sdk/README.md) shows how a server can control access to a signed playback ID. |
| 0:54 | The operator checks storage and delivery in **Usage**, then opens **Usage limits** for the environment. |
| 1:00 | The pines move four times as fast as the ridge. The learner selects the pines and Fieldwork confirms the answer. |
| 1:09 | The instructor opens analytics for the lesson. The preview and full lesson produced two plays and 23.6 seconds of recorded playing time in one automated browser session. |
| 1:18 | Run `./orilla up` from a clean copy. See [local setup and prerequisites](../README.md#run-locally). |

## A preview and a private video solve different problems

The [two embeds in the course](course.md) share a public playback ID. Their time limits control what the player shows. Anyone with that public link can remove the time limits and play the full lesson.

For a restricted lesson, keep the full video off public playback IDs. Authorize the viewer on your server and use a short-lived signed token. Keep your API credentials and signing key on the server. Publish a separate preview asset if you need a public trailer for restricted material.

The code sequence shows a condensed SDK excerpt and the recorded HTTP responses for the HLS master playlist on a separate signed ID. A request without a token returned **401**. A signed request returned **200**. Repeating the same signed request after revoking that ID returned **404**. Revoking one ID leaves other playback IDs unchanged.

## Try it yourself

[Start with an upload](demo.md), [add the two players](course.md#try-it-with-your-own-video) and enable [playback analytics](https://orilla-docs.orbicloud.app/analytics/). Play the embeds outside the library and allow time for the history to update. The earlier course walkthrough and this film were recorded in separate runs, so the totals differ slightly.
