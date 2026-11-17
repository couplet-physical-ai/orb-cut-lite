/** SPA entry: global styles (the vendored bay's design tokens) + the router shell. */
import { mount } from "svelte";
import "./cut/styles/app.css";
import "./app.css";
import App from "./App.svelte";

mount(App, { target: document.getElementById("app")! });
