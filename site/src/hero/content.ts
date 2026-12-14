import type { Story } from './story';

export const product = {
  "name": "Rulebook",
  "logo": "/identity/logo.svg",
  "harness": "Codex",
  "headline": [
    "Write a rule once.",
    "Use it across tools."
  ],
  "intro": "Keep your instructions in one place. Preview changes, resolve conflicts and generate the files each coding assistant reads.",
  "primary": {
    "label": "Install Rulebook",
    "href": "#install"
  },
  "secondary": {
    "label": "Read docs",
    "href": "/docs"
  }
} as const;

export const stories = [
  {
    "key": "a",
    "index": 0,
    "title": "Six ways to say it",
    "summary": "Rulebook puts the same npm test requirement into the instructions six coding tools read.",
    "cues": [
      {
        "at": 0,
        "speaker": "Codex",
        "text": "Six tools. Six different test commands."
      },
      {
        "at": 2,
        "speaker": "Claude",
        "text": "Run npm test before every PR. Write that once."
      },
      {
        "at": 5,
        "speaker": "Rulebook",
        "text": "Updating four files for six tools."
      },
      {
        "at": 9.8,
        "speaker": "Codex",
        "text": "Six tools agree. One place to edit."
      },
      {
        "at": 12.2,
        "speaker": "Claude",
        "text": "Turn off the ceiling fan!"
      }
    ],
    "dialogue": [
      "Require tests before every pull request in all six coding tools.",
      "I added the test requirement to all six tools.",
      "Which files changed?",
      "Four files changed. Claude, Codex and Antigravity share the same instructions."
    ]
  },
  {
    "key": "b",
    "index": 1,
    "title": "The hub upstairs",
    "summary": "Gemini subscribes a project to the team hub’s base pack and finds its review rule in AGENTS.md.",
    "cues": [
      {
        "at": 0,
        "speaker": "Gemini",
        "text": "How do we get the team’s review rule?"
      },
      {
        "at": 2.5,
        "speaker": "Pi",
        "text": "It’s in the team hub’s base pack."
      },
      {
        "at": 5,
        "speaker": "Gemini",
        "text": "I’ll subscribe this repo."
      },
      {
        "at": 8.6,
        "speaker": "Rulebook",
        "text": "AGENTS.md now asks for a maintainer review."
      },
      {
        "at": 11.6,
        "speaker": "Gemini",
        "text": "I can retire my copy key."
      }
    ],
    "dialogue": [
      "What review rule does our team share?",
      "The base pack asks a maintainer to review changes.",
      "Can this repo inherit it and keep our test rule?",
      "Yes. The project now includes both the shared review rule and the local test rule."
    ]
  },
  {
    "key": "c",
    "index": 2,
    "title": "Spot the difference",
    "summary": "Codex rebuilds AGENTS.md from the source rules to remove a stray yarn test instruction, then checks for drift.",
    "cues": [
      {
        "at": 0,
        "speaker": "Codex",
        "text": "Why does AGENTS.md also say yarn test?"
      },
      {
        "at": 2.6,
        "speaker": "Pi",
        "text": "Check the test rule in .rules."
      },
      {
        "at": 5,
        "speaker": "Rulebook",
        "text": "The source only calls for npm test."
      },
      {
        "at": 7.7,
        "speaker": "Codex",
        "text": "I’ll rebuild AGENTS.md and check it."
      },
      {
        "at": 10.7,
        "speaker": "Pi",
        "text": "They match. The magnifier can clock out."
      }
    ],
    "dialogue": [
      "Why does our project list two ways to run the tests?",
      "Someone added a second test instruction directly to the generated file.",
      "Rebuild it from the source and check it again.",
      "The extra line is gone. The generated files match the source again."
    ]
  }
] as const satisfies readonly [Story, Story, Story];
