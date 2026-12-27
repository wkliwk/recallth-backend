import { buildSystemPrompt } from '../services/chatService';

// Guard for #326: the chat system prompt sent to Gemini is built from an explicit
// allowlist of profile/cabinet fields. Identifiers (userId, _id, email, name) and
// internal audit data (changeHistory) must never reach the vendor.
describe('buildSystemPrompt data minimisation (#326)', () => {
  const profile = {
    _id: '65a000000000000000000001',
    userId: '65a000000000000000000002',
    email: 'someone@example.com',
    displayName: 'Secret Person',
    body: { height: 175, weight: 70, age: 30, sex: 'male' },
    diet: {},
    exercise: {},
    sleep: {},
    lifestyle: {},
    goals: { primary: ['sleep'] },
    bloodwork: { ldl: 3.1 },
    trainingGoals: [],
    focusAreas: [],
    sportsBackground: [],
    injuries: [],
    freeformNotes: 'note',
    changeHistory: [{ field: 'body.weight', oldValue: 1, newValue: 2, source: 'user_input', timestamp: new Date() }],
  };
  const cabinet = [
    {
      _id: '65a000000000000000000003',
      userId: '65a000000000000000000002',
      name: 'Magnesium',
      type: 'supplement',
      dosage: '400mg',
      frequency: 'daily',
      timing: 'evening',
      brand: 'X',
      purpose: 'sleep',
      notes: 'private-cabinet-note',
    },
  ];

  const prompt = buildSystemPrompt(profile as never, cabinet as never, 'en' as never, [], [], [], [], [], '');

  it('keeps the health fields the chat feature needs', () => {
    expect(prompt).toContain('Magnesium');
    expect(prompt).toContain('400mg');
    expect(prompt).toContain('"height": 175');
  });

  it('does not include identifiers, contact details or audit history', () => {
    for (const forbidden of [
      '65a000000000000000000001',
      '65a000000000000000000002',
      '65a000000000000000000003',
      'someone@example.com',
      'Secret Person',
      'changeHistory',
      'private-cabinet-note',
    ]) {
      expect(prompt).not.toContain(forbidden);
    }
  });
});
