// Loaded before every test file: they read the Turkish half of the messages. lang.test.mjs chooses for itself.
import { speakAs } from "../dist/index.js";

speakAs(() => "tr");
