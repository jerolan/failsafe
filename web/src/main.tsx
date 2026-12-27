import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <main className="center">
      <h1>Failsafe</h1>
      <p>The server is running.</p>
    </main>
  </StrictMode>,
);
