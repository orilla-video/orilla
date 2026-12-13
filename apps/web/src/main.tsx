import { createRoot } from "react-dom/client";
import App from "./app/App";
import "@uppy/core/css/style.min.css";
import "@uppy/dashboard/css/style.min.css";
import "./app/styles/index.css";

createRoot(document.getElementById("root")!).render(<App />);
