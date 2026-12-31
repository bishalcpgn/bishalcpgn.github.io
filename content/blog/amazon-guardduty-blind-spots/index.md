---
title: 'How Amazon GuardDuty works, and where it goes blind'
description: 'How Amazon GuardDuty works, and four blind spots where its findings never reach a person: DNS, Regions, accounts and noisy alerts, each with a quick check.'
date: '2027-01-01'
tags:
- AWS security
keywords:
- amazon guardduty
- guardduty multi-account setup
- guardduty dns findings
- guardduty suppression rules
- guardduty auto-enable organization
dark_figures: true
---

We run Amazon GuardDuty across a multi-account AWS organization. Detection wasn't where we struggled. What went wrong was findings that never reached a person: DNS queries it couldn't see, Regions where it wasn't running, accounts that were never enrolled, and alerts so noisy that people stopped reading them. In every case GuardDuty was working as designed and the console looked healthy.

Below is just enough of how GuardDuty works to explain those gaps, followed by each gap with a quick check you can run on your own setup.

## Logs in, findings out

GuardDuty is AWS's threat detection service. It reads logs about activity in your account and compares that activity with threat intelligence, such as known malicious IP addresses, domains and file hashes, and with machine learning models of what's normal for your account. Anything suspicious becomes a finding. It detects and reports, and doesn't block or fix anything.

Four things about how it works explain each of the blind spots below:

1. It reads three foundational sources: CloudTrail management events, VPC Flow Logs and Route 53 Resolver DNS query logs. It takes its own copy of each, so you don't need to turn on any logging first. Protection plans add more, such as S3 data events, Kubernetes audit logs and a [Runtime Monitoring](https://docs.aws.amazon.com/guardduty/latest/ug/runtime-monitoring.html) agent on your instances.
2. It's Regional. Each Region has its own detector, and a detector only sees activity in its own Region.
3. It runs per account. In an organization, each member account needs GuardDuty enabled before its activity is analyzed.
4. It never tells a person anything by itself. Findings wait in the console, and GuardDuty publishes them to EventBridge in near real time, but nobody hears about them until you add a rule that sends them somewhere people look.

Each finding has a type and a severity from Low to Critical. The type's name says what was detected and how: in `CryptoCurrency:EC2/BitcoinTool.B!DNS`, the suffix `!DNS` means the evidence came from DNS lookups. GuardDuty keeps findings for 90 days, and its Extended Threat Detection links related findings from a 24-hour window into a single attack sequence finding, always rated Critical.

## Where it goes blind

![Hand-drawn diagram of GuardDuty's path from logs to a person. CloudTrail management events, VPC Flow Logs, Route 53 Resolver DNS queries and protection plans feed a GuardDuty detector, which produces findings that go to EventBridge, then to your alert rule, then to a person. Red markers show the blind spots. 1: with a custom DNS resolver, no DNS queries arrive, so no !DNS findings. 2: a Region that isn't enabled, or an opt-in Region turned on later, has no detector. 3: an account isn't enrolled because auto-enable is set to NEW or isn't set in that Region. 4 appears three times: a broad suppression rule stops findings being sent and hides them from attack sequences; alerting on High only misses Low warnings such as CloudTrail logging being turned off; and too many or repeated alerts make people stop reading.](guardduty-blind-spots.png "The path from logs to a person. The numbers match the sections below, and blind spot 4 shows up in three places along the alert path.")

### 1. It only hears DNS that goes through AWS's resolver

Some of our EC2 instances used our own DNS resolvers, which is common in hybrid setups that need to resolve on-premises names. GuardDuty still analyzed their flow logs and API calls, but one of its three foundational sources was gone, and nothing said so. AWS's documentation is plain about it: with another resolver, such as Google DNS, OpenDNS or your own, "GuardDuty cannot access and process data from this data source."

You lose real detections that way. These EC2 finding types all come from DNS lookups:

| Finding type | What it means | Default severity |
|---|---|---|
| `Backdoor:EC2/C&CActivity.B!DNS` | The instance looked up a known command-and-control server | High |
| `CryptoCurrency:EC2/BitcoinTool.B!DNS` | The instance looked up a domain tied to cryptocurrency activity | High |
| `Trojan:EC2/DGADomainRequest.C!DNS` | The instance looked up generated domains, a common malware trick | High |
| `Trojan:EC2/BlackholeTraffic!DNS` | The instance looked up a domain that's redirected to a black hole IP address | Medium |

On a custom resolver, none of them can fire. An instance can be talking to a command-and-control server, and if the lookup goes to your own resolver, GuardDuty has no record of that lookup.

To spot VPCs that hand out custom DNS servers, check your DHCP option sets. `AmazonProvidedDNS` is fine. So are `169.254.169.253`, `fd00:ec2::253` and the VPC's base address plus two (`10.0.0.2` in a `10.0.0.0/16` VPC), because they're all the AWS resolver. Anything else is a gap:

```terminal
$ aws ec2 describe-dhcp-options \
>   --query "DhcpOptions[].[
>     DhcpOptionsId,
>     join(',', DhcpConfigurations[?Key=='domain-name-servers']
>       .Values[].Value)
>   ]" \
>   --output text

$ # Which VPC uses which option set:
$ aws ec2 describe-vpcs \
>   --query 'Vpcs[].[VpcId,DhcpOptionsId]' --output text
```

This won't catch DNS settings changed on the instance itself, such as a resolver configured in the operating system or in a container image, so treat it as a starting point.

To close the gap, keep instances on the AWS resolver and use [Route 53 Resolver forwarding rules](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-forwarding-outbound-queries.html) for on-premises domains. Instances still send every query to the AWS resolver, which GuardDuty reads, and the resolver forwards only the domains you name to your own DNS servers. Hybrid name resolution keeps working, and GuardDuty gets its DNS source back. The other option is Runtime Monitoring, which has its own DNS finding types, such as `Backdoor:Runtime/C&CActivity.B!DNS`, produced by its agent. AWS doesn't spell out how the agent observes DNS, so confirm it works with your resolver setup before relying on it.

### 2. It only watches the Regions where it's on

We first ran GuardDuty where our workloads ran. That leaves a gap exactly where an attacker would want one, because stolen credentials work in every Region. Someone using them to launch instances or create resources doesn't have to stay in the Regions you watch. AWS recommends enabling GuardDuty in all supported Regions so it can report unusual activity "even in Regions that you are not actively using."

A quiet Region costs little, because there's little data to analyze. It isn't quite free, since GuardDuty processes global service events, such as IAM and STS calls, in every Region where it's enabled. This loop prints how many detectors each Region has. A 0 means GuardDuty is off there:

```terminal
$ for region in $(aws ec2 describe-regions \
>     --query 'Regions[].RegionName' --output text); do
>   echo "$region $(aws guardduty list-detectors --region "$region" \
>     --query 'length(DetectorIds)' --output text)"
> done
```

Turn it on with `aws guardduty create-detector --enable --region <region>`, or, in an organization, from the delegated administrator so member accounts follow (see the next section). The list from `describe-regions` covers only the Regions enabled for your account. Opt-in Regions you haven't enabled can't run anything, so they aren't a gap until someone enables them, and then they need GuardDuty too.

A 1 isn't proof that GuardDuty is working, though. If someone suspended it, the detector is still there, but it no longer monitors anything or creates new findings. So check the status too, using the ID from `aws guardduty list-detectors`:

```terminal
$ aws guardduty get-detector --detector-id DETECTOR_ID \
>   --region us-east-1 --query Status --output text
```

`ENABLED` is what you want. `DISABLED` means GuardDuty isn't watching that account in that Region.

Run the loop in every account, not just one. A Region can be covered in the account you checked and empty in the account next to it.

### 3. "Enabled for the organization" doesn't mean every account

We set up GuardDuty through a delegated administrator and assumed every account was covered. Accounts that joined later weren't.

Organization setup has two steps, and it's easy to stop after the first. The management account names a delegated administrator, and only the management account can do this:

```terminal
$ aws guardduty enable-organization-admin-account \
>   --admin-account-id 111122223333
```

That makes 111122223333 the account that manages GuardDuty for everyone else, but it doesn't turn GuardDuty on in any member account. It also counts only in the Region where you ran it. Run it again with `--region` for every other Region where you use GuardDuty, and name the same account each time, because AWS doesn't allow a different one. The second step is a separate setting called auto-enable. `NEW` enrolls accounts that join from then on, `ALL` enrolls new and existing accounts, and `NONE` enrolls nothing. `NEW` is the trap: set it after your organization already has accounts, and every account that existed before stays unenrolled. The setting also applies only in the Region where you set it. And switching it to `NONE` doesn't turn GuardDuty off where it's already running, so the setting alone doesn't tell you what's covered.

From the delegated administrator, set `ALL` in each Region. `DETECTOR_ID` is the administrator's detector in that Region, which `aws guardduty list-detectors` returns:

```terminal
$ aws guardduty update-organization-configuration \
>   --detector-id DETECTOR_ID \
>   --auto-enable-organization-members ALL \
>   --region us-east-1
```

AWS notes that enrolling existing accounts this way can take up to 24 hours. The alternative is an [AWS Organizations GuardDuty policy](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_guardduty.html), which enables GuardDuty centrally across accounts and Regions. While a policy is active, the Regional auto-enable settings no longer apply, so pick one approach instead of mixing them. If you later detach the policy, GuardDuty stays enabled where it was.

Then check, instead of trusting the setting. Run this from the delegated administrator account, with permission to list the organization's accounts. It lists accounts in your organization that GuardDuty doesn't report as enabled in the current Region:

```terminal
$ aws organizations list-accounts \
>   --query 'Accounts[].Id' --output text \
>   | tr '\t' '\n' | sort > org.txt
$ aws guardduty list-members --detector-id DETECTOR_ID \
>   --only-associated true \
>   --query 'Members[?RelationshipStatus==`Enabled`].AccountId' \
>   --output text \
>   | tr '\t' '\n' | sort > gd.txt
$ comm -23 org.txt gd.txt
```

Expect the administrator account in the output, because it isn't a member of itself, along with any suspended accounts. Anything else is an account GuardDuty isn't watching in that Region. Like the Region loop, this needs repeating in every Region you've enabled.

If the management account is in the output, it needs an extra step. Other accounts get GuardDuty when they're added as members, but the management account must already have it on before you can add it. Turn it on there first, in each Region.

### 4. Too many alerts, and people stop reading

At one point our GuardDuty alerts turned into noise. Many were for activity we already knew about, people stopped reading them, and we were back where we started. What fixed it was suppression rules, kept narrow.

The tempting fix is to alert only on High and Critical. It cuts the volume, but some early warning signs are rated Low. `Stealth:IAMUser/CloudTrailLoggingDisabled`, someone turning off a CloudTrail trail, is Low by default, and so is `Discovery:IAMUser/AnomalousBehavior`, an API call GuardDuty's anomaly model flagged as unusual. A severity filter hides exactly the findings you'd want to see early.

A suppression rule archives matching findings as soon as they're created. GuardDuty still records them, but it doesn't send them to EventBridge, Security Hub CSPM, S3 exports or Detective, and attack sequences ignore them. So a rule that suppresses a whole finding type hides every future finding of that type, including the one that matters. AWS's guidance is to write rules only for findings you've repeatedly confirmed as false positives, and to keep each one focused. If you just want a finding out of the way, archive it by hand instead: manually archived findings still count toward attack sequences.

To see where the noise comes from, list the finding types with the most unarchived findings:

```terminal
$ aws guardduty get-findings-statistics --detector-id DETECTOR_ID \
>   --group-by FINDING_TYPE --max-results 10 \
>   --finding-criteria '{"Criterion": {
>     "service.archived": {"Equals": ["false"]}
>   }}' \
>   --query 'FindingStatistics.GroupedByFindingType[].[
>     TotalFindings, FindingType
>   ]' --output text
```

Then pin each rule to a specific source. This one, based on AWS's example, archives port scans only from a vulnerability scanner built from one known AMI:

```terminal
$ aws guardduty create-filter --detector-id DETECTOR_ID \
>   --name expected-scanner-portscans --action ARCHIVE \
>   --finding-criteria '{"Criterion": {
>     "type": {"Equals": ["Recon:EC2/Portscan"]},
>     "resource.instanceDetails.imageId": {"Equals": ["ami-0a7a207083example"]}
>   }}'
```

Port scans from anything else still come through. Before you add a rule, ask what it would hide if the thing it matches were compromised.

Rules need reviewing after you write them, because the environment they describe changes. `aws guardduty list-filters --detector-id DETECTOR_ID` lists your rules, and `get-filter` shows what each one matches. To see what's being hidden, list archived findings with `list-findings` and the criterion `{"service.archived": {"Equals": ["true"]}}`. If a rule written for one scanner is now archiving findings from instances you don't recognize, it's hiding more than it was written for.

Repeat alerts are worth checking too. When a finding recurs, GuardDuty sends an updated event, every six hours by default, so one ongoing finding can produce the same alert again and again. Decide whether an update should alert people again, and set up your rule and its destination to match.

## Test the path, not the setting

All four blind spots have the same shape: GuardDuty keeps working, and findings quietly fail to reach a person. That's why a quiet GuardDuty tells you nothing on its own.

The cost model makes full coverage easier than it sounds. GuardDuty charges for the volume of logs, events and workloads it analyzes, so quiet accounts and Regions are cheap. Each new account gets a 30-day free trial in each Region. The GuardDuty console shows your usage during the trial, and you can enter it in the AWS Pricing Calculator to estimate the cost afterwards.

The best single test is to send a sample finding through the whole path and see whether anyone hears about it:

```terminal
$ aws guardduty create-sample-findings --detector-id DETECTOR_ID \
>   --finding-types 'CryptoCurrency:EC2/BitcoinTool.B!DNS'
```

Sample findings have titles starting with `[SAMPLE]`. Run the test in every Region and account, and again after any change to your alerting, DNS or organization. If a sample never reaches anyone, fix that path before you trust GuardDuty's silence.

Which of these blind spots have you run into? Or is there one we haven't found yet? Tell us in the comments.

## Related posts

- [Amazon Inspector: why empty lists and CRITICAL labels mislead you](/blog/amazon-inspector-guide/)

## Sources

Checked on December 31, 2026.

- [What is Amazon GuardDuty?](https://docs.aws.amazon.com/guardduty/latest/ug/what-is-guardduty.html), [foundational data sources](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_data-sources.html), [the AWS resolver's addresses](https://docs.aws.amazon.com/vpc/latest/userguide/AmazonDNS-concepts.html) and [Runtime Monitoring](https://docs.aws.amazon.com/guardduty/latest/ug/runtime-monitoring.html)
- [Finding format](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_finding-format.html), [severity levels](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_findings-severity.html), and finding types for [EC2](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_finding-types-ec2.html) and [Runtime Monitoring](https://docs.aws.amazon.com/guardduty/latest/ug/findings-runtime-monitoring.html)
- [Extended Threat Detection](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty-extended-threat-detection.html) and [EventBridge integration](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_findings_cloudwatch.html)
- [Regions and endpoints](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_regions.html), [suspending GuardDuty](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_suspend-disable.html), [AWS Organizations](https://docs.aws.amazon.com/guardduty/latest/ug/guardduty_organizations.html), [adding members](https://docs.aws.amazon.com/guardduty/latest/ug/add-member-accounts-guardduty-organization.html), [auto-enable preferences](https://docs.aws.amazon.com/guardduty/latest/ug/set-guardduty-auto-enable-preferences.html) and [GuardDuty organization policies](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_guardduty.html)
- [Suppression rules](https://docs.aws.amazon.com/guardduty/latest/ug/findings_suppression-rule.html) and [sample findings](https://docs.aws.amazon.com/guardduty/latest/ug/sample_findings.html)
- [GuardDuty pricing](https://aws.amazon.com/guardduty/pricing/), [estimating GuardDuty cost](https://docs.aws.amazon.com/guardduty/latest/ug/monitoring_costs.html) and the [AWS CLI reference](https://docs.aws.amazon.com/cli/latest/reference/guardduty/)
