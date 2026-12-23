### Fixed
- **make-pdf keeps Chapter 1 when a markdown file opens with a `---` horizontal rule:** `stripFrontmatter` now strips a leading `--- ... ---` block only when it holds valid YAML frontmatter (at least one `key:` line and no unindented prose), so real YAML frontmatter is still stripped while a leading `---` thematic break keeps its content. Contributed by @Barack-zero-to-one (#5731).
