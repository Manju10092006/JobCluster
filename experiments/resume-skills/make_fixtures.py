"""Generate the versioned, entirely fictional benchmark documents."""
import json
from pathlib import Path
import re

TRAIN = {
    "inventory": "Toolbox: [{a}], [{b}], and [{c}]. Built a small prototype for an imaginary client.",
    "project_work": "Project work: shipped reports using [{a}] with [{b}]. Automated releases with [{c}].",
    "test_bench": "Maintained the training environment in [{a}]. Tested interfaces with [{b}] and [{c}].",
    "handoff": "Handoff notes: used [{a}] for the service. Added [{b}] and [{c}] to the tools list.",
    "internal_demo": "At the imaginary demo I used [{a}] and [{b}] in a toy service. I ran checks using [{c}].",
    "skills_header": "Summary of volunteer build\nTechnical skills\n[{a}] | [{b}] | [{c}]\nReviewed changes weekly.",
}
SKILL_PACKS = [
    ("Python", "PostgreSQL", "Docker"),
    ("TypeScript", "React", "GitHub Actions"),
    ("C++", "FastAPI", "Linux"),
    ("C#", "Spring Boot", "Redis"),
    ("Go", "Kubernetes", "SQL"),
    ("R", "Machine Learning", "Git"),
    ("Ruby on Rails", "Terraform", "Bash"),
    ("Node.js", "Angular", "AWS"),
    ("React Native", "Vue.js", "Java"),
    ("Scala", "PyTorch", "Jest"),
    ("Rust", "SQLite", "Playwright"),
    ("JavaScript", "TensorFlow", "CI/CD"),
]
TRAIN_EXTRA = {
    "word_ambiguity": [
        "I go to weekly meetings and react to review notes. Spring sessions focus on writing.",
        "We rest the equipment overnight and sketch ideas on paper. This is not a tool list.",
        "I built a simulation in [Go]. The next spring workshop will use printed notes.",
        "I use [React] for the frontend. I react quickly to written feedback from volunteers.",
        "In April, I completed a [Spring Boot] prototype and helped spring-clean the team room.",
        "I used [R] to plot a sample dataset. The classroom agenda also lists room R.",
        "I used [Sketch] to make a prototype. We also sketch ideas using pens and paper.",
        "Project notes: I use [C++] at the practice lab. I do not have experience with Java.",
    ],
}
# Deliberately different template families, kept out of training.
TEST = {
    "bullet_case_study": [
        "Sample deployment exercise\n• Provisioned a service using [Terraform]\n• Packaged with [Docker]\n• Queried [PostgreSQL]",
        "Demo service notes\n• Reworked the frontend in [TypeScript]\n• Added scenarios in [Playwright]\n• Ran them during CI",
        "Practice report\n• Charted mock scenarios in [R]\n• Verified benchmarks in [C++]\n• Wrote documentation",
    ],
    "narrative_ambiguity": [
        "When I go to the meetup, I bring a paper sketch. I used [React] to create the event page.",
        "I wrote new APIs with [Go] and production-like jobs with [Python]. At the meetup I go over sample code.",
        "Our spring project used [Java], alongside [Spring Boot]. We react to support requests in rotation.",
        "I did research with [SQL] and [Redis]. I read about Kubernetes but have not worked with it.",
        "I go to workshops in spring and react to feedback. My tasks involve scheduling and note taking.",
    ],
    "unseen_vocabulary": [
        "Prototype notes: I used [Polars] to process mock records and [Python] to generate summary tables.",
        "I delivered a toy schema using [DuckDB] and explored maps with [QGIS] in the practice session.",
        "Training summary: used [Haskell] to model the examples. Wrote down results in a plain notebook.",
        "A peer and I wired up [OpenTelemetry] in an imaginary service. I configured [Docker] for repeatable tests.",
    ],
    "unstructured_profile": [
        "Fictional portfolio snapshot. I use [GitHub Actions] and [Node.js] to maintain the sample site.",
        "In a simulated support rotation, I used [Linux] for local testing and [Bash] to collect logs.",
        "Built a sample workbook in [Python]. I managed document reviews and coordinated small check-ins.",
        "My interests include writing briefs, attending meetups and drawing simple designs on paper.",
    ],
}


# Development scenarios never contribute to fitting model weights.
DEVELOPMENT = {
    "service_checklist": [
        "Trial operations checklist: submit queries in [SQL]; build a test environment with [Docker].",
        "Sample classroom checklist: draw an agenda, review the attendance list, and lead a discussion.",
        "Workshop checklist: generate reports with [Python]; document procedures using test records.",
    ],
    "demo_retrospective": [
        "Retrospective for a fictional demo: we used [React] for charts and [TypeScript] for accessibility work.",
        "In our retrospective we shipped a practice container with [Docker]. We did not use Kubernetes.",
        "Our pretend event brief mentioned printed posters, room setup and volunteer scheduling.",
    ],
}

def document(group, split, index, marked):
    pieces, spans, cursor, offset = [], [], 0, 0
    for match in re.finditer(r"\[([^\]]+)\]", marked):
        prefix, surface = marked[cursor:match.start()], match[1]
        pieces.extend([prefix, surface])
        offset += len(prefix)
        spans.append([offset, offset+len(surface)])
        offset += len(surface)
        cursor = match.end()
    pieces.append(marked[cursor:])
    return {"id":group+"-"+str(index+1), "group":group, "split":split,
            "text":"".join(pieces), "spans":spans}

def fixtures():
    docs = [document(group,"train",i,t.format(a=a,b=b,c=c))
            for group,t in TRAIN.items() for i,(a,b,c) in enumerate(SKILL_PACKS)]
    for split, groups in (("train", TRAIN_EXTRA), ("development", DEVELOPMENT), ("test", TEST)):
        docs.extend(document(group,split,i,t) for group, examples in groups.items()
                    for i,t in enumerate(examples))
    return docs

if __name__ == "__main__":
    Path(__file__).with_name("synthetic.json").write_text(
        json.dumps(fixtures(), indent=2, ensure_ascii=False)+"\n",encoding="utf-8")
