'use strict';
/** Phase 4 - Ask API: plain-English answers with row citations. */
const express = require('express');
const { requireAuth } = require('../rbac');
const { answer, suggestions } = require('../chat');

const router = express.Router();
router.use(requireAuth);

router.get('/suggestions', (req, res) => {
  res.json({ suggestions: suggestions() });
});

router.post('/', (req, res) => {
  const message = req.body && req.body.message;
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'Ask a question first.' });
  }
  if (message.length > 300) {
    return res.status(400).json({ error: 'Questions are limited to 300 characters.' });
  }
  res.json(answer(message, req.user));
});

module.exports = router;
