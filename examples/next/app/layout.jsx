import "@orilla-video/player/style.css";

export default function Layout({ children }) {
  return (
    <html lang="en">
      <body
        style={{
          maxWidth: 800,
          margin: "4rem auto",
          padding: "0 1rem",
          fontFamily: "system-ui",
        }}
      >
        {children}
      </body>
    </html>
  );
}
