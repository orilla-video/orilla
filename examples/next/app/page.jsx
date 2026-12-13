"use client";
import { useState } from "react";
import dynamic from "next/dynamic";
import { uploadFile } from "@orilla-video/sdk/upload";

const Player = dynamic(() => import("./player"), { ssr: false });

export default function Page() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState(0);
  const [video, setVideo] = useState(null);
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    async function api(query = "") {
      const res = await fetch("/api/video" + query, {
        method: "POST",
        headers: { Authorization: "Bearer " + form.get("pass") },
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      return body;
    }
    setVideo(null);
    setProgress(0);
    setBusy(true);
    setMessage("Starting upload…");
    try {
      const session = await api();
      await uploadFile(session.url, form.get("file"), {
        onProgress: (bytes, total) => {
          setProgress(bytes / total);
          setMessage("Uploading…");
        },
      });
      setMessage("Processing…");
      const until = Date.now() + 300000;
      while (Date.now() < until) {
        const result = await api("?id=" + encodeURIComponent(session.id));
        if (result.status === "ready") {
          setVideo(result);
          setMessage("Ready");
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      setMessage("Still processing. Check the library before uploading again.");
    } catch (error) {
      setMessage(
        error.message === "Access denied."
          ? error.message
          : "Upload or processing failed. Check your video and server.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <main>
      <h1>Upload a public video</h1>
      <p>Anyone with the playback link can watch this video.</p>
      <form action="/api/video" method="post" onSubmit={submit}>
        <p>
          <label>
            Uploader password <input name="pass" type="password" required />
          </label>
        </p>
        <label>
          Video file <input name="file" type="file" accept="video/*" required />
        </label>
        <button disabled={busy}>Upload</button>
      </form>
      <p role="status">{message}</p>
      {busy && (
        <progress value={progress} max="1" aria-label="Upload progress" />
      )}
      {video && <Player descriptor={video} />}
    </main>
  );
}
