/**
 * Loads the background worker. Chromium keeps running the worker script a
 * browser profile already knows, even after the extension was updated; under a
 * file name it doesn't know yet, it reads the new one.
 */
importScripts('background.js');
