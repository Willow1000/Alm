import React from "react"
import ReactDOM from "react-dom/client"
import Dashboard from "./Dashboard"
import Overlay from "./Overlay"
import "./index.css"

const isDashboard = window.location.hash.startsWith("#/dashboard")
document.body.classList.add(isDashboard ? "dashboard" : "overlay")

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{isDashboard ? <Dashboard /> : <Overlay />}</React.StrictMode>
)
