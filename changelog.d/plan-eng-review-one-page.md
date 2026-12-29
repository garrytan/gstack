`/plan-eng-review` now has one job: finding what your plan forgot and fixing the plan. It reads the code the plan touches, works out what happens to data people already have, when two processes run at once, in the other features that use the same code, and when a step fails halfway, and writes each fix into the plan with a test for it. It asks you only what people will notice.

RESULT TO COME

You no longer get a separate review report, diagrams, confidence scores, a task list or a test-plan file: the plan itself is the result. It also no longer looks up a saved CEO plan or design doc on its own (name the file to include it), asks a second model, or reads what gstack learned in earlier sessions. For the product side of a plan, use `/plan-ceo-review`.
