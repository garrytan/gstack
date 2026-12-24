### For contributors
- The release tool now handles a `stable` branch that carries no release tag: it counts from the last published release behind it. Right before it moves `stable`, a release now publishes a `stable-release` check on that commit, so a GitHub branch rule can refuse every other push to `stable`.
