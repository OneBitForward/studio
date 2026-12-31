// Shared set-up for the headless Chrome tests (test/*-browser.test.js). The driver itself lives in
// selftest/headless-chrome.js, so studio selftest product-flow drives Chrome the same way. No tests in this file.
export { CHROME, consoleProblems, launchBrowser, wait } from "../selftest/headless-chrome.js";
