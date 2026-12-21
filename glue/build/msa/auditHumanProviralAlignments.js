/**
 * auditHumanProviralAlignments.js
 *
 * Final QC of the human proviral lineage alignment layer (AL_LINEAGE_*).
 * Run in GLUE project mode, after locus alignment build and before export.
 * Rename this .txt download to .js.
 *
 * Only exact, confirmed empty human locus alignment memberships may be
 * removed. No sequences, locus records, associations, curator files,
 * nomenclature or LTR alignments are modified.
 *
 * All reports describe the pre-cleanup snapshot. Execution status records
 * the outcome of the cleanup; rerun with a fresh output directory for a
 * post-cleanup snapshot. Reports are written before any database mutation.
 *
 * Revision 4. Helpers are local to this run. Index associations by locus.
 * Based on filterErvLineageAlignmentMembers.js.
 */

(function runHumanProviralAudit() {
// CONFIGURATION
var REMOVE_ZERO_COVERAGE = true; // false = strictly diagnostic
var LOW_MEMBER_COVERAGE = 50.0; // diagnostic, never a deletion threshold
var SHORT_ALIGNED_NT = 100;     // diagnostic estimate, never a deletion threshold
var LOCUS_SOURCE = "filtered_2026_10";
var LOCUS_ID_PREFIX = "RBRT"; // set to "" to include all sequences in this source
var ALIGNMENT_PREFIX = "AL_LINEAGE_";
var QC_ROOT = "tabular/locus/qc/proviral_alignment_audit";
var CURATOR_EVIDENCE = ["manual_curation", "curator_decision"];

var Files = Java.type("java.nio.file.Files");
var Paths = Java.type("java.nio.file.Paths");
var Charset = Java.type("java.nio.charset.StandardCharsets").UTF_8;
var ArrayList = Java.type("java.util.ArrayList");

function log(s) { glue.logInfo(String(s)); }
function query(cmd) {
    // Do not silently interpret a malformed command result as zero rows.
    var result = glue.tableToObjects(glue.command(cmd));
    if (result == null) throw new Error("Missing table result: " + cmd.join(" "));
    return result;
}
function norm(x) {
    if (x == null) return "";
    var s = String(x).trim();
    return s === "-" ? "" : s;
}
function num(x) {
    var s = norm(x);
    if (s === "") return null;
    var n = Number(s);
    return isFinite(n) && n >= 0 ? n : null;
}
function fmt(n) { return n == null ? "" : Number(n).toFixed(4); }
function pct(n,d) { return d ? fmt(100*n/d) : ""; }
function mean(a) {
    return a.length ? a.reduce(function(s,x){return s+x;},0)/a.length : null;
}
function median(a) {
    if (!a.length) return null;
    var b = a.slice().sort(function(x,y){return x-y;});
    var i = Math.floor(b.length/2);
    return b.length%2 ? b[i] : (b[i-1]+b[i])/2;
}
function unique(xs) {
    var seen={}, result=[];
    xs.forEach(function(x){if(!seen[x]){seen[x]=true;result.push(x);}});
    return result;
}
function isHuman(source,id) {
    return source === LOCUS_SOURCE && id !== "" &&
           id.indexOf(LOCUS_ID_PREFIX) === 0;
}
function bool(x) {
    var s=norm(x).toLowerCase();
    if(s==="true" || s==="1") return true;
    if(s==="false" || s==="0") return false;
    return null;
}
function alignmentForLineage(id) {
    return id.indexOf("ERV-") === 0 ?
        ALIGNMENT_PREFIX + id.substring(4).replace(/\./g,"_") : "";
}
function cell(x) {
    return x == null ? "" : String(x).replace(/[\t\r\n]/g," ");
}
function writeTsv(dir,name,headers,rows) {
    var lines=new ArrayList();
    lines.add(headers.join("\t"));
    rows.forEach(function(r){
        lines.add(headers.map(function(h){return cell(r[h]);}).join("\t"));
    });
    Files.write(dir.resolve(name),lines,Charset);
}
function inAlignment(name,cmd) {
    var rows;
    glue.inMode("/alignment/"+name,function(){rows=query(cmd);});
    return rows;
}
function inScopeSequenceId(id) { return isHuman(LOCUS_SOURCE,id); }

// Follow exportErvLineageAlignmentSegments.js: enter each mode separately.
function listMemberSegments(alignmentName, sourceName, sequenceID) {
    var segments;
    glue.inMode("/alignment/" + alignmentName, function() {
        glue.inMode("/member/" + sourceName + "/" + sequenceID, function() {
            segments = query(["list", "segment"]);
        });
    });
    if (segments == null || typeof segments.length !== "number") {
        throw new Error("Missing segment table for " + alignmentName + "/" + sequenceID);
    }
    return segments;
}

var MEMBER_HEADERS = [
    "alignment_name","reference_name","source_name","sequence_id","locus_id",
    "missillac_id","locus_type","is_mosaic","sequence_length","reference_member",
    "association_ids","lineage_ids","association_roles","evidence","confidence",
    "reference_coverage_pct","member_coverage_pct","estimated_aligned_member_nt",
    "min_ref_nt","max_ref_nt","min_member_nt","max_member_nt",
    "coverage_status","classification_status","diagnostic_flags",
    "planned_action","execution_status","error_message"
];
var ASSOC_HEADERS = [
    "locus_id","sequence_id","missillac_id","association_id","lineage_id",
    "association_role","evidence","confidence","curator_assignment",
    "expected_alignment","observed_alignment","member_coverage_pct",
    "reference_coverage_pct","pre_cleanup_status","post_cleanup_status",
    "review_reason"
];
var SUMMARY_HEADERS = [
    "alignment_name","parent_name","reference_name","human_members",
    "reference_members_in_human_source","expected_associations",
    "expected_loci","missing_expected_memberships","empty_members",
    "confirmed_empty_members","nonempty_members","low_nonzero_member_coverage",
    "short_aligned_estimate","coverage_anomalies","statistics_problems",
    "unexpected_memberships","ambiguous_memberships","missing_locus_links",
    "valid_coverage_count","mean_member_coverage_pct","median_member_coverage_pct",
    "mean_reference_coverage_pct","median_reference_coverage_pct",
    "mean_nonzero_member_coverage_pct","median_nonzero_member_coverage_pct",
    "zero_coverage_pct","planned_removals","removed","failed_removals",
    "remaining_direct_members_estimate"
];

// Load human sequence inventory. Use the actual sequence -> erv_locus link,
// not the assumption that sequenceID equals locus ID.
function loadSequences() {
    var byId={}, byLocus={};
    var rows=query(["list","sequence","--whereClause",
        "source.name = '"+LOCUS_SOURCE+"'",
        "sequenceID","length","erv_locus.id","erv_locus.missillac_id",
        "erv_locus.locus_type","erv_locus.is_mosaic"]);
    rows.forEach(function(r){
        var id=norm(r.sequenceID);
        if(!inScopeSequenceId(id)) return;
        if(byId[id]) throw new Error("Duplicate sequence: "+id);
        var s={id:id,locus:norm(r["erv_locus.id"]),length:num(r.length),
            missillac:norm(r["erv_locus.missillac_id"]),
            type:norm(r["erv_locus.locus_type"]),
            mosaic:norm(r["erv_locus.is_mosaic"])};
        byId[id]=s;
        if(s.locus) {
            if(!byLocus[s.locus]) byLocus[s.locus] = [];
            byLocus[s.locus].push(s);
        }
    });
    if(!Object.keys(byId).length) throw new Error("No in-scope human sequences; check source and prefix");
    return {byId:byId,byLocus:byLocus};
}

// Retain only associations for loci linked to this human source. An
// association to an entity other than a terminal lineage is not assumed
// to require an AL_LINEAGE_* membership.
function loadAssociations(seqs) {
    var entities={}, all=[], byLocus={}, byAlignment={}, names={};
    query(["list","custom-table-row","erv_lineage","id","entity_type"]).forEach(function(r){
        entities[norm(r.id)]=norm(r.entity_type);
        if(norm(r.entity_type)==="lineage") {
            var a=alignmentForLineage(norm(r.id));
            if(a) {
                if(!names[a]) names[a] = [];
                names[a].push(norm(r.id));
            }
        }
    });
    query(["list","custom-table-row","erv_locus_lineage_assoc","id",
        "erv_locus.id","erv_lineage.id","association_role","evidence","confidence"
    ]).forEach(function(r){
        var locus=norm(r["erv_locus.id"]), lineage=norm(r["erv_lineage.id"]);
        if(!seqs.byLocus[locus]) return;
        var a={id:norm(r.id),locus:locus,lineage:lineage,
            role:norm(r.association_role),evidence:norm(r.evidence),
            confidence:norm(r.confidence),entity:entities[lineage]||"",
            alignment:entities[lineage]==="lineage"?alignmentForLineage(lineage):""};
        a.curator=CURATOR_EVIDENCE.indexOf(a.evidence)>=0;
        all.push(a);
        if(a.alignment) {
            if(!byLocus[locus]) byLocus[locus] = [];
            byLocus[locus].push(a);
            if(!byAlignment[a.alignment]) byAlignment[a.alignment] = [];
            byAlignment[a.alignment].push(a);
        }
    });
    return {all:all,byLocus:byLocus,byAlignment:byAlignment,names:names};
}

function newSummary(al) {
    return {alignment_name:al.name,parent_name:norm(al["parent.name"]),
        reference_name:norm(al["refSequence.name"]),
        human_members:0,reference_members_in_human_source:0,
        expected_associations:0,expected_loci:0,missing_expected_memberships:0,
        empty_members:0,confirmed_empty_members:0,nonempty_members:0,
        low_nonzero_member_coverage:0,short_aligned_estimate:0,
        coverage_anomalies:0,statistics_problems:0,unexpected_memberships:0,
        ambiguous_memberships:0,missing_locus_links:0,planned_removals:0,
        removed:0,failed_removals:0};
}

// Examine direct members only. Join statistics to the direct member list;
// do not infer membership from coverage results alone.
function assessAlignment(al,seqs,assocs,membersByAlignment,memberRows,summaries) {
    var name=norm(al.name), summary=newSummary(al), stat={}, direct={};
    summaries[name]=summary;
    var expected=assocs.byAlignment[name]||[];
    summary.expected_associations=expected.length;
    summary.expected_loci=unique(expected.map(function(a){return a.locus;})).length;
    var members=inAlignment(name,["list","member","--whereClause",
        "sequence.source.name = '"+LOCUS_SOURCE+"'",
        "sequence.source.name","sequence.sequenceID","referenceMember"]);
    var mc=[],rc=[],nz=[];
    members.forEach(function(m){
        var source=norm(m["sequence.source.name"]), id=norm(m["sequence.sequenceID"]);
        if(!isHuman(source,id)) return;
        if(direct[id]) throw new Error("Duplicate direct member: "+name+"/"+id);
        direct[id]=m;
    });
    if(Object.keys(direct).length) {
        inAlignment(name,["show","statistics"]).forEach(function(r){
            var id=norm(r["sequence.sequenceID"]), source=norm(r["sequence.source.name"]);
            if(!isHuman(source,id)) return;
            if(!direct[id]) {
                throw new Error("Statistics row not in direct membership: "+name+"/"+id);
            }
            if(stat[id]) throw new Error("Duplicate statistics: "+name+"/"+id);
            stat[id]=r;
        });
    }
    Object.keys(direct).sort().forEach(function(id){
        if(!seqs.byId[id]) throw new Error("Member missing from source inventory: "+name+"/"+id);
        var s=seqs.byId[id], m=direct[id], r=stat[id]||{}, refMember=bool(m.referenceMember);
        var a = (assocs.byLocus[s.locus] || []).filter(function(association) {
            return association.alignment === name;
        });
        var mapAmbiguous=(assocs.names[name]||[]).length>1;
        var flags=[], cv="UNKNOWN", cls="MATCHED", action="RETAIN";
        var memberCov=num(r.memberNtCoveragePercent), refCov=num(r.referenceNtCoveragePercent);
        var bounds=[norm(r.minRefNt),norm(r.maxRefNt),norm(r.minMemberNt),norm(r.maxMemberNt)];
        var absentBounds=bounds.every(function(x){return x==="";});
        var validBounds=bounds.every(function(x){return num(x)!==null && num(x)>0 && Math.floor(num(x))===num(x);}) &&
            Number(bounds[0])<=Number(bounds[1]) && Number(bounds[2])<=Number(bounds[3]);
        var est=(s.length!==null && s.length>0 && memberCov!==null)?
            Math.round(s.length*memberCov/100):null;
        summary.human_members++;
        if(refMember===true) summary.reference_members_in_human_source++;
        if(refMember===null) flags.push("UNKNOWN_REFERENCE_MEMBER_STATUS");
        if(!s.locus) {
            cls="MISSING_LOCUS_LINK"; summary.missing_locus_links++;
        } else if(mapAmbiguous || a.length>1) {
            cls="AMBIGUOUS_ASSOCIATION"; summary.ambiguous_memberships++;
        } else if(!a.length) {
            cls="UNEXPECTED_MEMBERSHIP"; summary.unexpected_memberships++;
        }
        if(!stat[id] || memberCov===null || refCov===null) {
            cv="INVALID_OR_MISSING_STATISTICS";
        } else if(memberCov>100 || refCov>100) {
            cv="COVERAGE_ANOMALY"; summary.coverage_anomalies++;
        } else if(memberCov===0 && refCov===0 && absentBounds) {
            cv="ZERO_COVERAGE"; summary.empty_members++;
        } else if(memberCov>0 && refCov>0 && validBounds) {
            cv="NONEMPTY"; summary.nonempty_members++;
            if(memberCov<LOW_MEMBER_COVERAGE) {
                flags.push("LOW_MEMBER_COVERAGE"); summary.low_nonzero_member_coverage++;
            }
            if(est!==null && est<SHORT_ALIGNED_NT) {
                flags.push("SHORT_ALIGNED_NT_ESTIMATE"); summary.short_aligned_estimate++;
            }
        } else {
            cv="INCONSISTENT_STATISTICS";
        }
        if(cv==="ZERO_COVERAGE" || cv==="NONEMPTY") {
            mc.push(memberCov);rc.push(refCov);
            if(cv==="NONEMPTY") nz.push(memberCov);
        } else if(cv!=="COVERAGE_ANOMALY") summary.statistics_problems++;
        if(cv==="ZERO_COVERAGE") {
            flags.push("NO_ALIGNMENT_SUPPORT");
            if(a.some(function(x){return x.curator;})) flags.push("CURATOR_ASSIGNMENT_WITHOUT_ALIGNMENT_SUPPORT");
            // Confirm exact zero against underlying segments. Never remove
            // a protected reference or a member whose reference status is unknown.
            if(refMember===false) {
                var segments=listMemberSegments(name, LOCUS_SOURCE, id);
                if(segments.length===0) {
                    summary.confirmed_empty_members++;
                    action="REMOVE_ZERO_COVERAGE";summary.planned_removals++;
                } else {
                    flags.push("ZERO_COVERAGE_BUT_SEGMENTS_PRESENT");
                    summary.statistics_problems++;
                }
            } else flags.push("REFERENCE_OR_UNKNOWN_REFERENCE_STATUS_PROTECTED");
        }
        var output={
            alignment_name:name,reference_name:summary.reference_name,
            source_name:LOCUS_SOURCE,sequence_id:id,locus_id:s.locus,
            missillac_id:s.missillac,locus_type:s.type,is_mosaic:s.mosaic,
            sequence_length:s.length,reference_member:refMember,
            association_ids:a.map(function(x){return x.id;}).join(";"),
            lineage_ids:a.map(function(x){return x.lineage;}).join(";"),
            association_roles:a.map(function(x){return x.role;}).join(";"),
            evidence:a.map(function(x){return x.evidence;}).join(";"),
            confidence:a.map(function(x){return x.confidence;}).join(";"),
            reference_coverage_pct:fmt(refCov),member_coverage_pct:fmt(memberCov),
            estimated_aligned_member_nt:est,
            min_ref_nt:bounds[0],max_ref_nt:bounds[1],min_member_nt:bounds[2],max_member_nt:bounds[3],
            coverage_status:cv,classification_status:cls,diagnostic_flags:flags.join(";"),
            planned_action:action,execution_status:action==="REMOVE_ZERO_COVERAGE"?"NOT_ATTEMPTED":"RETAINED",
            error_message:""
        };
        memberRows.push(output);
        if(!membersByAlignment[name]) membersByAlignment[name] = {};
        membersByAlignment[name][id] = output;
    });
    summary.valid_coverage_count=mc.length;
    summary.mean_member_coverage_pct=fmt(mean(mc));
    summary.median_member_coverage_pct=fmt(median(mc));
    summary.mean_reference_coverage_pct=fmt(mean(rc));
    summary.median_reference_coverage_pct=fmt(median(rc));
    summary.mean_nonzero_member_coverage_pct=fmt(mean(nz));
    summary.median_nonzero_member_coverage_pct=fmt(median(nz));
    summary.zero_coverage_pct=pct(summary.empty_members,summary.human_members);
    summary.remaining_direct_members_estimate=summary.human_members;
    log(name+": human="+summary.human_members+", zero="+summary.empty_members+
        ", confirmed removal candidates="+summary.planned_removals);
}

// Reverse audit: classified loci without their expected direct membership,
// including alignments absent entirely. Scope is associations whose locus is
// linked to an in-scope sequence. Non-lineage classifications are excluded.
function associationReport(assocs,seqs,membersByAlignment,summaries,countMissing) {
    var rows=[];
    assocs.all.forEach(function(a){
        if(a.entity && a.entity!=="lineage") return;
        var ss=seqs.byLocus[a.locus]||[];
        ss.forEach(function(s){
            var m = (membersByAlignment[a.alignment] || {})[s.id];
            var pre="",post="",reason="";
            if(!a.entity || !a.alignment) {
                pre="UNMAPPABLE_LINEAGE";reason="Lineage ID/entity does not map to an AL_LINEAGE alignment";
            } else if((assocs.names[a.alignment]||[]).length>1) {
                pre="AMBIGUOUS_ALIGNMENT_MAPPING";reason="Multiple lineages map to this alignment name";
            } else if(!summaries[a.alignment]) {
                pre="EXPECTED_ALIGNMENT_ABSENT";reason="No alignment with the expected name";
            } else if(!m) {
                pre="MISSING_MEMBERSHIP";reason="No direct membership for expected alignment";
                if(countMissing) summaries[a.alignment].missing_expected_memberships++;
            } else if(m.coverage_status==="ZERO_COVERAGE") {
                pre="EMPTY_MEMBERSHIP";reason="No nucleotide alignment support";
            } else if(m.coverage_status!=="NONEMPTY") {
                pre="COVERAGE_REVIEW";reason=m.coverage_status;
            } else if(m.classification_status!=="MATCHED") {
                pre="CLASSIFICATION_REVIEW";reason=m.classification_status;
            } else if(m.diagnostic_flags.indexOf("LOW_MEMBER_COVERAGE")>=0 ||
                      m.diagnostic_flags.indexOf("SHORT_ALIGNED_NT_ESTIMATE")>=0) {
                pre="LOW_OR_SHORT_COVERAGE";reason=m.diagnostic_flags;
            } else {
                pre="REPRESENTED";
            }
            post= m && m.execution_status==="REMOVED" ? "REMOVED_EMPTY_MEMBERSHIP" : pre;
            rows.push({locus_id:a.locus,sequence_id:s.id,missillac_id:s.missillac,
                association_id:a.id,lineage_id:a.lineage,association_role:a.role,
                evidence:a.evidence,confidence:a.confidence,curator_assignment:a.curator,
                expected_alignment:a.alignment,observed_alignment:m?m.alignment_name:"",
                member_coverage_pct:m?m.member_coverage_pct:"",
                reference_coverage_pct:m?m.reference_coverage_pct:"",
                pre_cleanup_status:pre,post_cleanup_status:post,review_reason:reason});
        });
    });
    return rows;
}
function removeMember(r) {
    glue.inMode("/alignment/"+r.alignment_name,function(){
        glue.command(["remove","member","-m",r.source_name,r.sequence_id]);
    });
}
function saveReports(dir,phase,rows,associationRows,summaryRows) {
    writeTsv(dir,phase+"_members.tsv",MEMBER_HEADERS,rows);
    writeTsv(dir,phase+"_summary.tsv",SUMMARY_HEADERS,summaryRows);
    writeTsv(dir,phase+"_associations.tsv",ASSOC_HEADERS,associationRows);
    writeTsv(dir,phase+"_classification_review.tsv",ASSOC_HEADERS,
        associationRows.filter(function(r){return r.pre_cleanup_status!=="REPRESENTED";}));
    writeTsv(dir,phase+"_curator_review.tsv",ASSOC_HEADERS,
        associationRows.filter(function(r){return r.curator_assignment &&
            r.pre_cleanup_status!=="REPRESENTED";}));
    writeTsv(dir,phase+"_zero_coverage.tsv",MEMBER_HEADERS,
        rows.filter(function(r){return r.coverage_status==="ZERO_COVERAGE";}));
}
function main() {
    if(typeof REMOVE_ZERO_COVERAGE!=="boolean" || !isFinite(LOW_MEMBER_COVERAGE) ||
       LOW_MEMBER_COVERAGE<0 || LOW_MEMBER_COVERAGE>100 ||
       !isFinite(SHORT_ALIGNED_NT) || SHORT_ALIGNED_NT<0 ||
       !/^[A-Za-z0-9_.-]+$/.test(LOCUS_SOURCE)) throw new Error("Invalid configuration");
    // New directory per run preserves previous QC evidence.
    var root=Paths.get(QC_ROOT);
    Files.createDirectories(root);
    var dir=Files.createTempDirectory(root,"audit_"+new Date().toISOString().replace(/[^0-9]/g,"").substring(0,14)+"_");
    log("Human proviral alignment audit v4: "+dir.toString());
    log("REMOVE_ZERO_COVERAGE="+REMOVE_ZERO_COVERAGE+"; source="+LOCUS_SOURCE);
    var seqs=loadSequences(), assocs=loadAssociations(seqs);
    var alignments=query(["list","alignment","--whereClause",
        "name like '"+ALIGNMENT_PREFIX+"%'","name","parent.name","refSequence.name"])
        .filter(function(a){return norm(a.name).indexOf(ALIGNMENT_PREFIX)===0;});
    if(!alignments.length) throw new Error("No proviral lineage alignments found");
    alignments.sort(function(a,b){return String(a.name).localeCompare(String(b.name));});
    var members=[], membersByAlignment={}, summaries={};
    alignments.forEach(function(a){assessAlignment(a,seqs,assocs,membersByAlignment,members,summaries);});
    var associations=associationReport(assocs,seqs,membersByAlignment,summaries,true);
    var summaryRows=alignments.map(function(a){return summaries[norm(a.name)];});
    var candidates=members.filter(function(r){return r.planned_action==="REMOVE_ZERO_COVERAGE";});
    if(!members.length) throw new Error("No human lineage alignment memberships found; check configuration");
    // All pre-cleanup reports must succeed before any remove member command.
    saveReports(dir,"pre",members,associations,summaryRows);
    log("Pre-cleanup reports saved. Removal candidates: "+candidates.length);
    var failure=null;
    if(REMOVE_ZERO_COVERAGE) {
        for(var i=0;i<candidates.length;i++) {
            var r=candidates[i], sum=summaries[r.alignment_name];
            try {
                // Reconfirm underlying segments immediately before deletion.
                var segs=listMemberSegments(r.alignment_name, r.source_name, r.sequence_id);
                if(segs.length!==0) throw new Error("Member acquired segments since initial audit");
                removeMember(r);
                r.execution_status="REMOVED";sum.removed++;
                sum.remaining_direct_members_estimate--;
            } catch(e) {
                r.execution_status="FAILED";r.error_message=String(e);
                sum.failed_removals++;failure=e;
                log("Cleanup stopped: "+r.alignment_name+"/"+r.sequence_id+": "+e);
                break;
            }
        }
    } else {
        candidates.forEach(function(r){r.execution_status="DRY_RUN";});
    }
    // Preserve pre-cleanup counts. Final reports show actions/outcomes, not
    // a second coverage measurement. Unattempted removals remain explicit.
    var finalAssociations=associationReport(assocs,seqs,membersByAlignment,summaries,false);
    saveReports(dir,"final",members,finalAssociations,summaryRows);
    writeTsv(dir,"removal_log.tsv",MEMBER_HEADERS,candidates);
    log("Alignments="+alignments.length+"; human direct memberships="+members.length+
        "; zero coverage="+members.filter(function(r){return r.coverage_status==="ZERO_COVERAGE";}).length+
        "; candidates="+candidates.length+
        "; removed="+candidates.filter(function(r){return r.execution_status==="REMOVED";}).length);
    log("Reports: "+dir.toString());
    if(failure!==null) throw new Error("Cleanup stopped after a failed command; inspect final reports and database. "+failure);
    log("Complete. No locus-lineage associations or curator decisions were changed.");
}
main();
}());

