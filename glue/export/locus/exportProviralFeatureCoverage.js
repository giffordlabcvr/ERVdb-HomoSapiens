// glue/export/locus/exportProviralFeatureCoverage.js
// Run in project ervdb after alignment cleanup. Read-only GLUE commands.
// Coverage is GLUE referenceNtCoverage (%) for each reference feature.
// Each run creates a new directory. Publish only runs containing COMPLETE.txt.
// A blank feature cell means no corresponding reference annotation.

(function exportProviralFeatureCoverage() {
    // Relative to the JVM working directory. An absolute OUTPUT_DIR also works.
    var OUTPUT_DIR = "web-app/proviral-feature-coverage";
    var LOCUS_SOURCE = "filtered_2026_10";
    var FEATURES = ["gag", "pro", "pol", "env"];
    var ONLY_ALIGNMENT = ""; // e.g. AL_LINEAGE_1_Iota_M_1 for a test
    var PREFIX = "AL_LINEAGE_";

    var Paths = Java.type("java.nio.file.Paths");
    var Files = Java.type("java.nio.file.Files");
    var UTF8 = Java.type("java.nio.charset.StandardCharsets").UTF_8;

    function norm(value) {
        return value == null ? "" : String(value).trim();
    }

    function query(words) {
        var rows = glue.tableToObjects(glue.command(words));
        if (rows == null) throw new Error("No table for " + words.join(" "));
        return rows;
    }

    function writeLine(writer, cells) {
        var line = cells.join("\t");
        if (/[\r\n]/.test(line) || line.split("\t").length !== cells.length) {
            throw new Error("Invalid TSV field in " + line);
        }
        writer.write(line);
        writer.newLine();
    }

    function referenceFeatures(referenceName) {
        var available = {};
        glue.inMode("/reference/" + referenceName, function() {
            var rows = query(["list", "feature-location"]);
            rows.forEach(function(row) {
                var feature = norm(row["feature.name"]);
                if (!feature) throw new Error("Missing feature.name on " + referenceName);
                available[feature] = true;
            });
        });
        return available;
    }

    function readCoverage(name, ref, feature, members, ids) {
        // Use the demonstrated -c form. Filter descendants by alignmentName.
        var rows = query(["show", "member", "feature-coverage",
                          "-c", "-r", ref, "-f", feature]);
        rows.forEach(function(row) {
            if (norm(row.alignmentName) !== name ||
                norm(row.sourceName) !== LOCUS_SOURCE) return;

            var id = norm(row.sequenceID);
            var member = members[id];
            if (!member) throw new Error("Unexpected coverage row " + name + "/" + id);
            var raw = norm(row.referenceNtCoverage);
            var value = Number(raw);
            var label = name + "/" + id + "/" + feature;
            if (!raw || !isFinite(value) || value < 0) {
                throw new Error("Invalid referenceNtCoverage for " + label);
            }
            if (member.coverage[feature] != null) {
                throw new Error("Duplicate coverage for " + label);
            }
            if (value > 100) glue.logInfo("Coverage above 100% for " + label + " = " + raw);
            member.coverage[feature] = raw;
        });
        ids.forEach(function(id) {
            if (members[id].coverage[feature] == null) {
                throw new Error("Missing coverage for " + name + "/" + id + "/" + feature);
            }
        });
    }

    function exportAlignment(alignment, data, index) {
        var name = norm(alignment.name);
        var ref = norm(alignment["refSequence.name"]);
        var members = {};
        var ids = [];
        var available = {};
        var annotated = [];

        glue.inMode("/alignment/" + name, function() {
            var rows = query(["list", "member", "sequence.source.name",
                              "sequence.sequenceID", "sequence.erv_locus.id"]);
            rows.forEach(function(row) {
                if (!norm(row["sequence.source.name"])) throw new Error("Missing source on " + name);
                if (norm(row["sequence.source.name"]) !== LOCUS_SOURCE) return;
                var id = norm(row["sequence.sequenceID"]);
                var locus = norm(row["sequence.erv_locus.id"]);
                if (!id || !locus || locus === "-" || members[id]) {
                    throw new Error("Missing locus/ID or duplicate member " + name + "/" + id);
                }
                ids.push(id);
                members[id] = { locus: locus, coverage: {} };
            });
        });

        if (ref && ref !== "-") {
            available = referenceFeatures(ref);
        } else if (ids.length) {
            throw new Error("No constraining reference for " + name);
        }
        FEATURES.forEach(function(feature) {
            if (available[feature]) annotated.push(feature);
        });
        ids.sort();
        if (ids.length) {
            glue.inMode("/alignment/" + name, function() {
                annotated.forEach(function(feature) {
                    readCoverage(name, ref, feature, members, ids);
                });
            });
        }
        ids.forEach(function(id) {
            var member = members[id];
            var cells = [name, ref, LOCUS_SOURCE, id, member.locus];
            FEATURES.forEach(function(feature) {
                cells.push(available[feature] ? member.coverage[feature] : "");
            });
            writeLine(data, cells);
        });
        var summary = [name, ref, ids.length];
        FEATURES.forEach(function(feature) {
            summary.push(available[feature] ? "1" : "0");
        });
        writeLine(index, summary);
        glue.logInfo(name + " members=" + ids.length + " features=" + annotated.join(","));
        return ids.length;
    }

    var base = Paths.get(OUTPUT_DIR).toAbsolutePath().normalize();
    glue.logInfo("Proviral feature coverage v2 output base " + base.toString());
    Files.createDirectories(base);
    var alignments = query(["list", "alignment", "--whereClause",
        "name like 'AL_LINEAGE_%'", "name", "refSequence.name"]).filter(function(row) {
        var name = norm(row.name);
        return name.indexOf(PREFIX) === 0 && (!ONLY_ALIGNMENT || name === ONLY_ALIGNMENT);
    });
    if (!alignments.length) throw new Error("No matching proviral alignments");
    alignments.sort(function(a,b) { return String(a.name).localeCompare(String(b.name)); });

    var dir = Files.createTempDirectory(base, ONLY_ALIGNMENT ? "test_" : "export_");
    glue.logInfo("Writing coverage to " + dir.toString());
    var data = Files.newBufferedWriter(dir.resolve("proviral_feature_coverage.tsv"), UTF8);
    var total = 0;
    try {
        var index = Files.newBufferedWriter(dir.resolve("reference_features.tsv"), UTF8);
        try {
            var header = ["alignment_name","reference_name","source_name","sequence_id","locus_id"];
            var indexHeader = ["alignment_name","reference_name","human_members"];
            FEATURES.forEach(function(feature) {
                header.push(feature + "_coverage_pct");
                indexHeader.push(feature + "_annotated");
            });
            writeLine(data, header);
            writeLine(index, indexHeader);
            alignments.forEach(function(row) {
                total += exportAlignment(row, data, index);
            });
            if (!total) throw new Error("No members found for source " + LOCUS_SOURCE);
        } finally { index.close(); }
    } finally { data.close(); }

    var message = "source=" + LOCUS_SOURCE + " alignments=" + alignments.length +
                  " memberships=" + total + " scope=" + (ONLY_ALIGNMENT || PREFIX + "*");
    var marker = Files.newBufferedWriter(dir.resolve("COMPLETE.txt"), UTF8);
    try { marker.write(message); } finally { marker.close(); }
    glue.logInfo("Coverage export complete " + message + " in " + dir.toString());
}());
