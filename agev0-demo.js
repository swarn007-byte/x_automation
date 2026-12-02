import { Router } from 'express';
import { draftReply } from './agev0.js';

const post = {
  id: 'launch', label: 'Launch announcement',
  text: 'Orbit Hackathon is a weekend for building with people who care about the same problems. Bring an idea or find your team at kickoff.',
  date: '2026-12-01T12:00:00Z'
};

const profile = [
  { id: 'team-faq', label: 'Team size FAQ', text: 'Orbit Hackathon FAQ. The team size for Orbit Hackathon is 2–4 people. If you’re coming solo, you can find teammates at kickoff.' },
  { id: 'venue', label: 'Venue announcement', text: 'Orbit Hackathon venue. The Orbit Hackathon takes place at Studio 6, Riverside Campus.' },
  { id: 'schedule', label: 'Schedule announcement', text: 'Orbit Hackathon schedule. Check-in for the Orbit Hackathon opens at 9 am on Saturday.' },
  { id: 'entry', label: 'Registration update', text: 'Orbit Hackathon registration. The Orbit Hackathon is free to enter, and registration closes Friday at 6 pm.' },
  { id: 'projects', label: 'Project guidelines', text: 'Orbit Hackathon guidelines. Teams can bring an idea, but the project must be built during the Orbit Hackathon.' },
  { id: 'past', label: 'Previous event', text: 'Night Shift Design Sprint had teams of 5–6 people and was hosted downtown.' }
];

const comments = [
  { id: 'team', handle: 'maya_codes', initials: 'M', text: 'Team size kitni hai?', time: '10:42' },
  { id: 'followup', parentId: 'team', handle: 'maya_codes', initials: 'M', text: 'Can we register with just two people?', time: '10:44' },
  { id: 'travel', handle: 'arjun_builds', initials: 'A', text: 'Travel reimbursement milega?', time: '10:46' }
];

export function createAgev0Demo(index) {
  const router = Router();
  router.get('/', (req, res) => res.json({ post, comments, profile }));
  router.post('/draft', async (req, res) => {
    const comment = comments.find(entry => entry.id === req.body?.commentId);
    if (!comment) return res.status(404).json({ error: 'Select a demo comment first.' });
    const parent = comments.find(entry => entry.id === comment.parentId);
    const account = req.session.agev0DemoAccount;
    let indexed = [];
    let unavailable = false;
    if (index && account) {
      try {
        indexed = await index.retrieve(account, { comment, parent, post }, { keywordOnly: true });
      } catch {
        unavailable = true;
      }
    }
    const result = await draftReply({ comment, parent, post, profile, indexed, demo: true });
    if (unavailable) result.notice = 'The source index is unavailable. This result uses the demo posts.';
    res.json(result);
  });
  return router;
}
