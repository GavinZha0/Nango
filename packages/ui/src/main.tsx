import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { SharedArtifactView } from "./components/artifacts/SharedArtifactView";
import "./index.css";

const shareMatch = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(window.location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>{shareMatch ? <SharedArtifactView token={shareMatch[1]!} /> : <App />}</StrictMode>,
);
