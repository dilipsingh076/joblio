import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

const root = document.getElementById("root");
if (!root) throw new Error("no #root — web/index.html has changed");

createRoot(root).render(<App />);
