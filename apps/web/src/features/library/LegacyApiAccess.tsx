import { useState, type FormEvent } from "react";
import { Brand } from "../../app/WorkspaceShell";
import { api } from "../../shared/api/asset-client";
import { Icon } from "./Icon";
import { errorMessage } from "./formatters";
import type { LibraryPage } from "./types";

export function LegacyApiAccess({
  onConnected,
}: {
  onConnected: (key: string, library: LibraryPage) => void;
}) {
  const [credential, setCredential] = useState("");
  const [error, setError] = useState("");
  const [connecting, setConnecting] = useState(false);
  async function connect(event: FormEvent) {
    event.preventDefault();
    setConnecting(true);
    setError("");
    try {
      const key = credential.trim();
      const library = await api<LibraryPage>(key, "/v1/assets");
      onConnected(key, library);
      setCredential("");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setConnecting(false);
    }
  }
  return (
    <main className="connect-page">
      <div className="connect-brand">
        <Brand />
        <span className="local-label">Video platform</span>
      </div>
      <div className="connect-layout">
        <section className="connect-intro">
          <div className="intro-rule" />
          <h1>
            Your library.
            <br />
            From upload
            <br />
            to playback.
          </h1>
          <p>
            Manage your videos in one place. Follow processing and check
            playback before sharing.
          </p>
          <div className="intro-flow">
            <span>Upload</span>
            <Icon name="arrow" size={16} />
            <span>Process</span>
            <Icon name="arrow" size={16} />
            <span>Play</span>
          </div>
        </section>
        <section className="connect-form">
          <span className="credential-icon">
            <Icon name="key" size={25} />
          </span>
          <h2>Connect your workspace</h2>
          <p>Enter your API key to access the library.</p>
          <form onSubmit={connect}>
            <label htmlFor="api-key">API key</label>
            <input
              id="api-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={credential}
              onChange={(event) => setCredential(event.target.value)}
              required
              placeholder="Your access key"
              aria-describedby="key-help"
            />
            <p id="key-help" className="field-help">
              The key is used for this session. You will need to enter it again
              after closing or reloading the page.
            </p>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button
              className="primary wide"
              disabled={connecting || !credential.trim()}
            >
              {connecting ? "Connecting…" : "Open library"}
              <Icon name="arrow" size={18} />
            </button>
          </form>
        </section>
      </div>
      <footer className="connect-footer">
        Orilla Video · Your own video-on-demand platform
      </footer>
    </main>
  );
}
