# Precog

Prepare for user actions before they take place.

## Description

- This project attaches a mouse listener to the document.
- It watches mouse movement and figures out where the mouse will go based on its previous path and speed.
- The historic path length limit should have a reasonable default. It clears when the mouse stops.
- DOM elements can be watched by passing Precog selectors.
- At every given time it decides how certain it is that a user will stop their mouse on a DOM element
- The user can attach listeners to fire at thresholds.
- This can be used to, for instance, start preloading assets or a page.
- The "backend", that makes decisions should be pluggable. Imagine one day I plug in a decision model like JEV.

## Demo page

- Along with the library code, there should be a demo page.
- The demo page should be minimal: swiss design, black, white, gray and red.
- Below the heading, description, logo etc, there should be some scattered dom elements.
- When the user moves their mouse, the elements should change based on how sure we are the user will stop on it.
