---
title: 'Amazon Inspector: why empty lists and CRITICAL labels mislead you'
description: 'A hands-on guide to Amazon Inspector: what it checks, what it quietly skips, and how to decide which findings to fix first.'
date: '2026-12-31'
tags:
- AWS security
keywords:
- amazon inspector
- aws vulnerability scanning
- inspector ec2 scanning
- inspector ecr scanning
- epss
- runtime reachability
dark_figures: true
---

We run Amazon Inspector in production, and the two signals we learned to trust least are an empty findings list and a CRITICAL label.

An empty list often means Inspector isn’t looking. Maybe a scan type is switched off, or an instance can’t be read. Maybe an image has aged out of the scan window, or a new CVE hasn’t reached Inspector’s data yet. None of that shows up as a finding. CRITICAL fails the other way: it can send you to a server where there’s nothing to install yet, while a flaw with a patch waiting sits further down the list on a public server. In an account where servers, images and functions change every day, either mistake leaves real exposure in place while the dashboard looks calm.

The first half of this article explains how Inspector’s three scanners work and what they miss. In the second half we set it up, list what it isn’t scanning, and write one query that finds what to fix first.

## Three scanners, one list

[Amazon Inspector](https://docs.aws.amazon.com/inspector/latest/user/what-is-inspector.html) is AWS’s vulnerability management service. Once it’s on, it finds what you run and keeps checking it, because a library that was fine on the day you deployed it can turn out to have a serious flaw a month later. It has three scanners:

- The package scanner checks the operating system packages and programming libraries on EC2 instances, in container images in Amazon ECR (AWS’s container registry), in Lambda functions and in machine images (AMIs). It compares them with more than 50 feeds of publicly known vulnerabilities, called CVEs. With a connector it can also check virtual machines, images and functions in Azure and Google Cloud.
- The network scanner reads the network settings of your EC2 instances to see which ports someone outside could reach.
- The code scanner reads the code in Lambda functions and in GitHub or GitLab repositories and looks for mistakes such as injection flaws.

![Hand-drawn architecture of Amazon Inspector. EC2 instances feed the network scanner and the package scanner. ECR images, AMIs, and Azure and Google Cloud workloads feed the package scanner. Lambda functions feed the package and code scanners, and code repositories feed the code scanner. All three produce findings, which go to the console and API, EventBridge and Security Hub CSPM, except that code findings don’t go to Security Hub CSPM.](inspector-scanners.png "Which scanner checks which resource. Whatever they find ends up in one list.")

Each problem a scanner detects becomes a finding. We’ll follow one example through the rest of the article: web-1, a made-up public web server with three ordinary problems. Its web framework has a known vulnerability, SSH and an admin panel on port 8443 are open to the internet, and someone on the team has written code with an injection flaw. This is the finding for the framework, trimmed to the fields that matter:

```json
{
  "type": "PACKAGE_VULNERABILITY",
  "title": "CVE-YYYY-NNNNN - webframework",
  "severity": "HIGH",
  "inspectorScore": 7.5,
  "status": "ACTIVE",
  "fixAvailable": "YES",
  "exploitAvailable": "YES",
  "epss": { "score": 0.6 },
  "packageVulnerabilityDetails": {
    "vulnerabilityId": "CVE-YYYY-NNNNN",
    "vulnerablePackages": [
      {
        "name": "webframework",
        "version": "2.3.1",
        "fixedInVersion": "2.3.4",
        "runtimeReachability": "REACHABLE"
      }
    ]
  },
  "resources": [{ "type": "AWS_EC2_INSTANCE", "id": "i-0123456789abcdef0" }]
}
```

You can read findings in the console or through the API. Inspector also sends them to EventBridge and Security Hub CSPM, though code scanner findings don’t go to Security Hub CSPM. When you fix the problem, a later scan notices and closes the finding. The fixing is still your job: Inspector doesn’t patch anything, and it won’t tell you if someone is attacking a server. That’s what Amazon GuardDuty is for.

The three fields to learn are `fixAvailable`, `epss` (the chance that someone exploits the flaw in the next 30 days) and `runtimeReachability` (whether the vulnerable package was running at the last scan). `severity` is the field to read with suspicion. But first, the findings that never appear at all.

## When an empty list doesn’t mean you’re safe

Inspector reports what it finds. It doesn’t report what it couldn’t look at, so a gap in coverage looks exactly like a clean account. There are four ways to end up with a gap.

### Scans that are switched off

Turning Inspector on starts package scanning for EC2, ECR and Lambda, plus the network scanner for EC2. Machine images, Lambda code, code repositories, other clouds and CIS benchmark checks each have to be enabled separately. web-1’s injection flaw, for example, stays invisible until you connect the app’s repository, because the code scanner doesn’t read code on EC2 instances. You can run Inspector for months believing it checks your code when it never has.

Even with code scanning on, the setup matters. If scans run only on pull requests, the findings show up in GitHub or GitLab and never reach Inspector. And in npm projects the scanner reads `package.json` but skips `package-lock.json`, which leaves your indirect dependencies unchecked.

### Resources it can’t read

Container images and Lambda functions need no setup. EC2 does, because Inspector has to find out somehow what’s installed. It can get the package list from the SSM Agent if AWS Systems Manager manages the instance, or once a day from a temporary snapshot of the instance’s disks. Hybrid mode uses the agent where there is one and snapshots everywhere else. That’s the safer choice, since an instance Inspector can’t read produces no findings at all.

If you have the agent, you can also move to the newer [VM Scanner](https://docs.aws.amazon.com/inspector/latest/user/inspector-vm-scanner.html). It finds packages in eight programming languages instead of three, and it reports the reachability you saw in the finding above. AWS doesn’t let you switch back, so try it in a test account first.

Some resources are skipped even with everything switched on:

- Container images stop being rescanned 7 days after they were last pushed or used, unless you lengthen the window.
- Inspector ignores Lambda functions that nobody has invoked or updated in 90 days.
- Snapshot scanning skips instances with 8 or more volumes or more than 1,200 GB of storage.
- Stopped instances aren’t scanned, but their old findings stay active.
- A port opened and closed again between two network scans may never show up.

### Findings that close without a fix

A closed finding isn’t always a fixed one. Inspector also closes findings when you delete the resource or when it stops scanning it. That’s what happens to images that fall out of the rescan window.

![Hand-drawn lifecycle of an Inspector finding. A new finding is Active. A suppression rule moves it to Suppressed, and deleting the rule moves it back. It becomes Closed when it is fixed, when the resource is gone, or when the resource leaves the scan window. It returns to Active if the problem comes back within 7 days, and is deleted after 30 days, or 3 days if the resource is gone or out of scope.](finding-lifecycle.png "The life of a finding, from the day it’s opened until it’s deleted.")

Before you count a finding as fixed, check that the resource is still being scanned. For findings you’ve decided to live with, write a [suppression rule](https://docs.aws.amazon.com/inspector/latest/user/findings-managing-supression-rules.html). Keep it narrow, say one CVE on one team’s resources, or it may hide something new later.

### Findings that arrive late

Inspector doesn’t check everything all the time. Most scans start when something changes: there’s a new instance, new software or a new image push, or Inspector adds a relevant CVE to its own vulnerability database. A few run on a timer:

| Resource | When Inspector checks it |
|---|---|
| EC2 with the agent | When software changes or a relevant CVE is added. Inspector reads the SSM inventory every 30 minutes by default |
| EC2 without the agent | Every 24 hours |
| ECR images and Lambda functions | On push or deploy, and when a relevant CVE is added (images only inside the rescan window) |
| Network paths | Every 12 hours |

So a finding can be late for two reasons. One is the timer. A flaw on an instance scanned without the agent can wait up to a day for its finding, and a port you opened this morning may not appear until the next network scan.

The other is the data. Inspector re-checks your resources when a CVE reaches its database, not when it’s published, and AWS doesn’t say how long the gap is. The CVE can also arrive incomplete. If the vendor hasn’t scored it yet, the finding’s severity is `UNTRIAGED`, and there may be no EPSS score either. AWS also notes that CISA and Amazon threat intelligence isn’t available for every CVE. For the first day or so after a big announcement, read an empty result as “not known yet” and check the vendor’s advisory for the affected versions.

## When CRITICAL isn’t the priority

Severity is the label Inspector puts first. It can be too low as well as too high.

### Rated too low: the open admin panel

Every 12 hours, the network scanner reads your route tables and security groups and works out which EC2 ports someone outside could reach. On web-1 it finds both SSH and the admin panel, but it doesn’t rate them the same.

![Hand-drawn diagram of the same server, web-1, three times. With SSH open to the internet, port 22 gets a Medium finding because SSH is on AWS’s port list. With the admin panel open to the internet, port 8443 gets an Informational finding because it isn’t on the list. With the security group blocking 8443, the path is closed and there is no finding.](open-ports.png "The admin panel is as exposed as SSH, but Inspector rates it Informational.")

SSH is on [AWS’s list](https://docs.aws.amazon.com/inspector/latest/user/findings-understanding-severity.html) of known ports and 8443 isn’t. That’s enough to give the admin panel the lowest rating there is, even though anyone on the internet can reach it. Hide Informational findings to cut down on noise and this is the kind of problem you stop seeing.

### Rated too high: the CRITICAL with nothing to install

Now put web-1 next to batch-1, another made-up server that runs an internal job:

|               | batch-1            | web-1             |
|---------------|--------------------|-------------------|
| Role          | Internal batch job | Public web server |
| Severity      | CRITICAL (9.8)     | HIGH (7.5)        |
| Fix available | NO                 | YES               |
| EPSS          | 0.01               | 0.60              |
| Reachability  | `NOT_REACHABLE`    | `REACHABLE`       |

Sort by severity and you’d open batch-1 first, only to learn that there’s no fix for its flaw yet and nothing to install. The flaw on web-1 has a patch waiting, and it’s on a public server where someone is far more likely to exploit it.

The two less familiar rows matter most. EPSS puts the chance that someone exploits web-1’s flaw in the next 30 days at 60%, against 1% for batch-1’s. Reachability tells you whether the vulnerable package was running when Inspector last scanned the instance. On EC2 you need the VM Scanner to get it. Container images are different, because Inspector never runs them: it judges from where the package’s files sit in the image. Add fix availability to those two and you know more than severity can tell you on its own.

## Set it up

Before you start, make sure you have:

- Permission to manage Inspector. The AWS managed policy `AmazonInspector2FullAccess_v2` covers every Inspector command below, and AWS recommends it over the older `AmazonInspector2FullAccess`. To only read findings, `AmazonInspector2ReadOnlyAccess` is enough.
- A recent version of AWS CLI v2. Older versions reject newer filters such as `runtimeReachability` and `ecrImageInUseCount`.
- The right Region. The commands run against your default Region. Add `--region` or set `AWS_REGION` to work elsewhere.

### 1. Turn it on

In the console, open Amazon Inspector, choose [Get Started](https://docs.aws.amazon.com/inspector/latest/user/getting_started_tutorial.html) and then Activate Amazon Inspector. From the CLI:

```terminal
$ # The same scans the console turns on: packages on EC2, ECR and
$ # Lambda. Add LAMBDA_CODE to scan Lambda code as well.
$ aws inspector2 enable --resource-types EC2 ECR LAMBDA
```

Inspector runs separately in each Region, so repeat this wherever you have resources. This loop covers every Region enabled for your account:

```terminal
$ for region in $(aws ec2 describe-regions \
>     --query 'Regions[].RegionName' --output text); do
>   echo "== $region"
>   aws inspector2 enable --resource-types EC2 ECR LAMBDA \
>     --region "$region"
> done
```

If a Region comes back under `failedAccounts`, check its `errorCode`. `ALREADY_ENABLED` is harmless. `ACCESS_DENIED` or `BLOCKED_BY_ORGANIZATION_POLICY` means a permission or organization policy is in the way.

With AWS Organizations, you can let one account run Inspector for the rest. From the management account, in each Region you use, run `aws inspector2 enable-delegated-admin-account --delegated-admin-account-id 111122223333`, then turn on member accounts from that account by adding `--account-ids` to `enable`.

### 2. Change two settings

Switch EC2 scanning to hybrid mode and give container images a longer rescan window. The default 7 days may be too short if you run images outside ECS or EKS, where Inspector can’t see that they’re in use. Do this early, because a longer window doesn’t bring back images that have already expired.

```terminal
$ # Agent where possible, snapshots everywhere else.
$ aws inspector2 update-configuration \
>   --ec2-configuration scanMode=EC2_HYBRID

$ # Rescan images for 30 days. If they don't run on ECS or EKS,
$ # set pullDateRescanMode to LAST_PULL_DATE instead.
$ aws inspector2 update-configuration \
>   --ecr-configuration '{
>     "rescanDuration": "DAYS_30",
>     "pullDateRescanDuration": "DAYS_30",
>     "pullDateRescanMode": "LAST_IN_USE_AT"
>   }'
```

### 3. Find what isn’t being scanned

This is the check that makes an empty list worth trusting. It lists every resource Inspector is skipping, and why:

```terminal
$ aws inspector2 list-coverage \
>   --query "coveredResources[?scanStatus.statusCode=='INACTIVE'].[
>     resourceType, resourceId, scanStatus.reason
>   ]" \
>   --output text
```

The output looks something like this (IDs shortened):

```text
AWS_EC2_INSTANCE          i-0abc1234def567890                UNMANAGED_EC2_INSTANCE
AWS_ECR_CONTAINER_IMAGE   arn:aws:ecr:…/web-1/sha256:3f9a…   SCAN_ELIGIBILITY_EXPIRED
```

`UNMANAGED_EC2_INSTANCE` means Systems Manager isn’t managing the instance, so there’s no agent to read from. `SCAN_ELIGIBILITY_EXPIRED` is an image that has fallen out of the rescan window. Fix these before you rely on anything else Inspector tells you.

### 4. Send findings to the right people

Inspector publishes findings to EventBridge, AWS’s event bus, and [from there](https://docs.aws.amazon.com/inspector/latest/user/findings-managing-automating-responses.html) you can forward them to email or Slack. Tag each resource with the team that owns it, and you’ll know who should deal with each finding. Forward network findings at every severity, or nobody will hear about web-1’s admin panel.

If your team already works in Security Hub, the findings can go there too. AWS has two services with that name:

- [Security Hub CSPM](https://docs.aws.amazon.com/inspector/latest/user/securityhub-integration.html) puts findings from many AWS services in one list. Once it’s on, Inspector’s findings arrive without extra setup, minus the code scanner’s. When Inspector closes a finding, Security Hub CSPM archives it.
- [Security Hub](https://docs.aws.amazon.com/securityhub/latest/userguide/what-is-securityhub-v2.html) is the newer one. With its Essentials plan, it combines findings from Inspector, GuardDuty, Macie and Security Hub CSPM into [exposure findings](https://docs.aws.amazon.com/securityhub/latest/userguide/exposure-findings.html). Each one describes a risk that several problems create together, such as a known vulnerability on a server the internet can reach.

Neither of them helps with a coverage gap, because they only get what Inspector has found.

## Find what to fix first

This query uses all three fields. It returns active findings in software that’s running, where a fix exists and someone has a fair chance of exploiting the flaw:

```terminal
$ aws inspector2 list-findings \
>   --filter-criteria '{
>     "findingStatus": [{"comparison": "EQUALS", "value": "ACTIVE"}],
>     "fixAvailable": [{"comparison": "EQUALS", "value": "YES"}],
>     "epssScore": [{"lowerInclusive": 0.1}],
>     "vulnerablePackages": [{
>       "runtimeReachability": {"comparison": "EQUALS", "value": "REACHABLE"}
>     }]
>   }' \
>   --query 'findings[].[severity,epss.score,resources[0].id,title]' \
>   --output text
```

For our two servers, web-1 comes back and batch-1 doesn’t:

```text
HIGH    0.6    i-0123456789abcdef0    CVE-YYYY-NNNNN - webframework
```

Treat the 0.1 as a starting point. Raise it if you get more results than you can work through, and lower it if almost nothing comes back.

Start with the highest EPSS. Every finding in this list has a fix, and its `fixedInVersion` tells you what to upgrade to: 2.3.4 for web-1’s framework. The owner tags from step 4 tell you which team should do it. After the upgrade, Inspector rescans and closes the finding on its own. Run the coverage query again before you count it as fixed, because a finding also closes when its resource stops being scanned.

Lambda, network and code findings have no reachability value, which means this query never returns them. Review those separately. web-1’s admin panel and injection flaw are both in that group.

## When the next big CVE lands

The query above is for your everyday backlog. On the day a serious vulnerability is announced, you need to know whether you’re running the affected software, where, and whether attackers are already exploiting it. Search by the CVE’s ID. For Log4Shell, this lists only the container images running on ECS or EKS, with each finding’s ARN:

```terminal
$ aws inspector2 list-findings \
>   --filter-criteria '{
>     "vulnerabilityId": [{"comparison": "EQUALS", "value": "CVE-2021-44228"}],
>     "ecrImageInUseCount": [{"lowerInclusive": 1}]
>   }' \
>   --query 'findings[].[resources[0].id,findingArn]' \
>   --output table
```

Drop the `ecrImageInUseCount` line to see every affected resource, running or not. Inspector updates the in-use count once a day, so a very recent deployment may be missing.

To see whether the flaw is being exploited, pass one of those ARNs to `batch-get-finding-details`:

```terminal
$ aws inspector2 batch-get-finding-details \
>   --finding-arns <finding-arn> \
>   --query 'findingDetails[0].[cisaData,exploitObserved,epssScore]'
```

A `dateAdded` in `cisaData` means that CISA, the US cybersecurity agency, has put the CVE on its list of vulnerabilities known to be exploited. `exploitObserved` shows when attacks were first and last seen.

If the search comes back empty, that’s the empty list again. Run the coverage query before you relax, because the affected machine may be one Inspector isn’t scanning. In the first day or so after the announcement, Inspector may also not have caught up with the CVE yet. Check the vendor’s advisory too.

### Search the SBOM while Inspector catches up

Inspector can’t show a finding for a CVE it doesn’t know yet, but it does know what’s installed. You can export that inventory as a [software bill of materials](https://docs.aws.amazon.com/inspector/latest/user/sbom-export.html) (SBOM), which lists every package in a resource. You get one for each active resource, as a JSON file in an S3 bucket, in CycloneDX 1.4 or SPDX 2.3 format.

You need a bucket in the same Region as your findings and a KMS key, and both need a [policy that lets Inspector use them](https://docs.aws.amazon.com/inspector/latest/user/findings-managing-exporting-reports.html). This command exports the SBOMs of your container images:

```terminal
$ aws inspector2 create-sbom-export \
>   --report-format CYCLONEDX_1_4 \
>   --resource-filter-criteria '{
>     "resourceType": [
>       {"comparison": "EQUALS", "value": "AWS_ECR_CONTAINER_IMAGE"}
>     ]
>   }' \
>   --s3-destination '{
>     "bucketName": "amzn-s3-demo-bucket",
>     "keyPrefix": "sbom",
>     "kmsKeyArn": "<kms-key-arn>"
>   }'
```

Leave out `--resource-filter-criteria` to export every resource. The command prints a `reportId`, and `get-sbom-export --report-id` shows when the export has `SUCCEEDED`. Then download the files and search them for the package named in the advisory. For Log4Shell, that’s `log4j-core`:

```terminal
$ aws s3 sync s3://amzn-s3-demo-bucket/sbom sbom
$ grep -rl 'log4j-core' sbom
```

Each file that `grep` prints belongs to one resource that has the package. Compare its version with the advisory and you know where to patch, even though no finding has appeared yet.

The SBOM shows what was installed on the day you exported it, so run the export again when you need a current one. Resources Inspector isn’t scanning are missing from it too, and so are Windows instances scanned with the agent.

## What it costs

Every scan in this article has a price, and some of the settings above change it. A 30-day rescan window, for example, means more image rescans. These are the main prices for US East (N. Virginia), with the rest on the [pricing page](https://aws.amazon.com/inspector/pricing/).

| What’s scanned                  | Price                                   |
|---------------------------------|-----------------------------------------|
| EC2 instance, with the agent    | $1.25 a month                           |
| EC2 instance, without the agent | $1.75 a month, plus snapshot storage    |
| Container image                 | $0.09 first scan, $0.01 per rescan      |
| Lambda function                 | $0.30 a month, $0.90 with code scanning |
| Code repository                 | $0.15 per analysis                      |
| Image or SBOM in a pipeline     | $0.03 per scan                          |

EC2 and Lambda costs are easy to estimate because they follow your instance and function counts. Images and repositories are harder, because you pay per scan and the total depends on how often they’re rescanned. Most scan types have a 15-day free trial. The console projects your monthly cost, and that number is worth checking before the trial ends.

## Where to start

Inspector is built for software that runs on AWS. If most of your images live elsewhere, an open source scanner such as [Trivy](https://github.com/aquasecurity/trivy) or [Grype](https://github.com/anchore/grype) may suit you better.

If your workloads are on AWS, start with the coverage query and fix whatever is keeping resources from being scanned. Until that’s done, don’t trust an empty list. Then triage by fix, EPSS and reachability instead of severity. For web-1, that means patching the web framework first. The open admin panel and the injection flaw come next, and neither appears in the triage query, so don’t stop when that list is empty.
