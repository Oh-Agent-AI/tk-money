# Orders Manual & Agent Verification Checklist

This Markdown Project Feature Map demonstrates the declarative `.md` format under `<projectDir>/verification/features/`.
Only the structured `json feature-map` block and plain prose notes are parsed and hashed — no commands or scripts are ever executed.

```json feature-map
{
  "schema": "project-feature-map/v1",
  "mapId": "orders-manual-checklist",
  "version": "1.0.0",
  "title": "Orders Copy & UX Checklist",
  "description": "Non-browser declarative observation checklist for independent reviewers.",
  "appType": "general",
  "checks": [
    {
      "id": "copy-accuracy",
      "title": "Verify order confirmation and error copy matches specification",
      "runner": "manual_or_agent",
      "entry": {
        "route": "/orders/new",
        "surface": "web",
        "method": "UI"
      },
      "preconditions": [
        "Candidate deliverable has been bound to the active review instance"
      ],
      "steps": [
        { "action": "observe", "label": "Inspect candidate copy against acceptance criteria" }
      ],
      "assertions": [
        {
          "kind": "custom_observation",
          "expected": "Validation failed",
          "description": "Error guidance copy is explicit and actionable"
        }
      ],
      "edgeBehaviors": {
        "exception": "Missing required fields produce an explicit user-facing message.",
        "cancellation": "Cancelling a draft confirms no order was submitted.",
        "persistence": "Confirmation wording reflects persisted state only after write succeeds."
      },
      "evidenceRequirements": [
        { "kind": "observation_note", "required": true, "redactSensitive": true }
      ]
    }
  ]
}
```
