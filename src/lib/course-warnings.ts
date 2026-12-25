// Old runs stored a writer's observations in the same list as file failures.
// Only group known formats. A new failure must stay visible in full.
export function courseWarnings(lines: readonly string[]) {
  const issues: string[] = [], advice: string[] = [], details: string[] = [];
  const topics = new Set<string>(), omitted = new Set<string>();
  let pictures = false;
  for (const line of new Set(lines)) {
    if (/^Week \d+: No new activities recommended\./.test(line)) {
      details.push(line);
      continue;
    }
    const source = line.match(/^((?:Week \d+ · )?C\d+(?:\.\d+)*) · (?:missing evidence|source note) · ([\s\S]+)$/);
    if (source) {
      topics.add(source[1]);
      details.push(source[1] + " · " + source[2]);
      continue;
    }
    const size = line.match(/^(Week \d+): left out .+ \(too big for one result\)$/);
    if (size || /^Week \d+: (?:Reference|Lesson|Overview) .+?: (?:\d+ pictures? (?:is|are) named but not shown|mentions a picture)/.test(line)) {
      if (size) omitted.add(size[1]);
      pictures = true;
      details.push(line.replace(/^(Week \d+: )Reference\b/, "$1Lesson").replace("the Reference's", "the Lesson's"));
    } else if (pictures && /^Week \d+: \d+ more like these$/.test(line)) {
      details.push(line);
    } else if (line) issues.push(line);
  }
  if (omitted.size) advice.push([...omitted].join(", ") + " · Pictures were left out to fit an older size limit. Select that week's files and reprocess them to include the pictures.");
  else if (pictures) advice.push("A page refers to a picture it may not show. Check the original slide before using that example.");
  if (topics.size) advice.push("Source notes for " + topics.size + (topics.size === 1 ? " topic" : " topics") +
    ". Each note covers the pages the AI saw for that part. Check the finished Lesson before adding files. AI working may differ from the lecturer’s answer.");
  return { issues, advice, details };
}
