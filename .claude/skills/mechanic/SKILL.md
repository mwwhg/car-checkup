---
name: mechanic
description: Ask the expert mechanic about the user's car. Explains health, fault codes, readings and modules in plain English. Use for "is this bad?", "what does this code mean?", "give me a check-up", or any question about the car's data.
---

Hand the user's question to the `mechanic` agent (`.claude/agents/mechanic.md`) with the Agent tool, `subagent_type: "mechanic"`. Pass the question word for word, the car's folder name in `cars/`, and anything the user said about the car's state. If there is no question, ask for a full plain-English check-up.

Relay the answer as it is. Do not add your own diagnosis. If the mechanic is not sure what a code means, leave that in.
