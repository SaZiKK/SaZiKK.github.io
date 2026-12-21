---
layout: null
permalink: '/:path/swconf.js'
# Kept with purge=true so any legacy Service Worker still importing swconf.js stops caching immediately.
---

const swconf = {
  purge: true,
  resources: [],
  allowHosts: [],
  denyPaths: []
};
