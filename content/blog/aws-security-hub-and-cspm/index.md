---
title: 'AWS Security Hub and Security Hub CSPM: two services, one name'
description: 'AWS has two services called Security Hub. What each one costs, which plan the CLI turns on by default, and why alert rules for one miss the other.'
date: '2027-01-02'
tags:
- AWS security
keywords:
- aws security hub
- security hub cspm
- security hub essentials
- security hub pricing
- ocsf vs asff
- security hub eventbridge
dark_figures: true
---

Amazon Inspector and Amazon GuardDuty both send their findings to Security Hub. But AWS now has two services with that name, and they don't receive findings in the same format, don't cost the same, and don't turn on the same way.

Our last two posts covered [Inspector](/blog/amazon-inspector-guide/) and [GuardDuty](/blog/amazon-guardduty-blind-spots/). This post follows their findings to Security Hub. Two things here can catch you out. First, one CLI command starts a paid plan if you run it as written. Second, alert rules and parsers built for the older service don't work with the newer one, and you get no warning.

## Two services, one name

Security Hub CSPM is the older service. It used to be called Security Hub. It checks how your AWS resources are set up, using sets of rules called standards. Two common ones are AWS Foundational Security Best Practices (FSBP) and the CIS AWS Foundations Benchmark. Each failed check becomes a finding. CSPM writes its findings in ASFF, a format AWS created.

Security Hub is the newer service. It collects findings from CSPM, GuardDuty and Inspector in one console. AWS sends those findings to it automatically, at no extra charge. It writes findings in OCSF, an open format.

The newer Security Hub has two main plans:

| | Security Hub (free plan) | Security Hub Essentials (paid) |
|---|---|---|
| Console, automation rules, ticketing, EventBridge | Yes | Yes |
| Findings from CSPM, GuardDuty and Inspector | Yes | Yes |
| Exposure findings that join related findings | No | Yes |
| Unused access findings, network scanning, resource inventory | No | Yes |
| Azure and Google Cloud connectors | No | Yes |
| API name | `SECURITYHUB` | `SECURITYHUB_ESSENTIALS` |

With Essentials, the AI inventory lists the AI and machine learning resources in your accounts, such as Amazon Bedrock and SageMaker resources and self-hosted models. The Azure and Google Cloud connectors bring posture checks, Inspector vulnerability scans and an asset inventory for those clouds into Security Hub. You can't create one without Essentials, but you can still connect those clouds directly in CSPM or Inspector. Setup needs work on the other cloud's side too. There's also an MCP App, in public preview, that lets an AI agent investigate your exposure findings. It runs on your machine and only reads data.

AWS also sells a separate Extended plan. It lets you buy partner security products from the Security Hub console and pay for them on your AWS bill.

AWS recommends turning on both services. Without CSPM, Security Hub has no configuration findings to show.

## Where Inspector and GuardDuty findings go

GuardDuty and Inspector send their findings to CSPM on their own. CSPM just has to be turned on in the same account and Region.

- GuardDuty sends new findings within five minutes. It sends updates based on its own "Updated findings" setting. If a GuardDuty suppression rule archives a finding, that finding is never sent.
- Inspector sends all of its findings as soon as the connection is active, except Code Security findings, which stay in Inspector.

AWS also sends findings from all three services to the newer Security Hub. On the paid Essentials plan, it also joins findings about the same resource into one exposure finding.

In AWS's example, a Lambda function has three findings. Inspector finds a vulnerable package with a known exploit, and CSPM finds that the function allows public access and isn't in a VPC. Essentials joins them into one Critical exposure finding and lists the three findings under it. This joining of findings is the main thing you pay for.

![Hand-drawn diagram of how findings reach AWS Security Hub. Amazon GuardDuty, Amazon Inspector and Security Hub CSPM send findings into AWS Security Hub, which is free and shows them side by side in OCSF. CSPM checks configuration and writes ASFF, using an AWS Config recorder that is service-linked with Essentials. Security Hub can add the paid Essentials plan, which correlates findings into exposure findings, and sends findings to EventBridge as Findings Imported V2 events and to Jira Cloud and ServiceNow. EventBridge feeds your alert rule for new Critical findings. Red warning markers show the traps: suppressed GuardDuty findings never arrive; parsers written for ASFF miss OCSF field names; the CLI default and organization policies with no plan pick Essentials; CSPM events share the source aws.securityhub, so match on detail-type; and every update sends another event, so change a finding's status when someone picks it up.](security-hub-findings-flow.png "How findings reach Security Hub")

## Name the plan when you enable Security Hub

The console and the CLI have different defaults. The console turns on the free plan unless you choose Essentials. The CLI does the opposite. If you leave out `--security-hub-plan`, the [AWS CLI reference](https://docs.aws.amazon.com/cli/latest/reference/securityhub/enable-security-hub-v2.html) says "the default is SECURITYHUB_ESSENTIALS."

So always name the plan. Then check which plan you got:

```terminal
$ aws securityhub enable-security-hub-v2 \
>   --security-hub-plan SECURITYHUB \
>   --region us-east-1

$ aws securityhub describe-security-hub-v2 \
>   --query SecurityHubPlan --output text --region us-east-1
```

Essentials has a 30-day free trial. So if an account gets Essentials by mistake, you won't see a charge at first. To switch plans, use `update-security-hub-v2 --security-hub-plan SECURITYHUB`. Running `enable-security-hub-v2` again with a different plan doesn't work. It fails with a `ConflictException`.

The free plan is only available in commercial Regions. Security Hub also works one Region at a time. Repeat these steps in each Region you use. You can then pick a home Region that collects findings from the others.

## Turn on Security Hub CSPM too

Turning on Security Hub doesn't turn on CSPM. You turn it on with a separate command.

When you turn on CSPM from the API, it also turns on two standards by default: FSBP and CIS v1.2.0. CIS v1.2.0 is the oldest CIS version. Newer ones are available too: v1.4.0, v3.0.0 and v5.0.0. So skip the defaults, look up the version you want, and turn that on:

```terminal
$ aws securityhub enable-security-hub \
>   --no-enable-default-standards --region us-east-1

$ # Find the ARN for the CIS version you want:
$ aws securityhub describe-standards --region us-east-1 \
>   --query "Standards[?contains(Name, 'CIS')].[Name,StandardsArn]" \
>   --output text

$ # Enable FSBP and your CIS version (replace CIS_STANDARD_ARN):
$ aws securityhub batch-enable-standards --region us-east-1 \
>   --standards-subscription-requests '[
>     {"StandardsArn": "arn:aws:securityhub:us-east-1::standards/aws-foundational-security-best-practices/v/1.0.0"},
>     {"StandardsArn": "CIS_STANDARD_ARN"}
>   ]'
```

CSPM needs AWS Config to run its checks. With Essentials, CSPM sets up its own Config recorder. On the free plan, [AWS's pages disagree](https://aws.amazon.com/security-hub/faqs/) about this, so check that Config is recording, or turn it on yourself. On the free plan, CSPM is billed on its own, mainly per security check. Essentials includes it.

## Organization policies default to Essentials too

In AWS Organizations, you can turn on Security Hub for many accounts with a policy. The plan goes in a section called `hub_configurations`. If you leave it out, the policy turns on Essentials. This policy turns on the free plan in all supported Regions:

```json
{
  "securityhub": {
    "enable_in_regions": { "@@assign": ["ALL_SUPPORTED"] },
    "disable_in_regions": { "@@assign": [] },
    "hub_configurations": {
      "default": { "pricing_plan": { "@@assign": "securityhub" } }
    }
  }
}
```

It can also go the other way. If some accounts already use Essentials, [AWS warns](https://docs.aws.amazon.com/securityhub/latest/userguide/securityhub-v2-enable.html) that a policy without it "can disable the Essentials plan for them." Test any policy change on one organizational unit first.

## Is Essentials worth paying for?

Essentials is billed per resource unit. One EC2 instance is one unit. So are 12 Lambda functions, 18 container images, or 125 IAM users and roles. [AWS's pricing example](https://aws.amazon.com/security-hub/pricing/) uses $3.75 per unit per month in US East.

Take a made-up account with 50 EC2 instances, 120 Lambda functions, 180 container images and 250 IAM users and roles. That comes to 72 units, or about $270 a month.

Not all of that is new cost. AWS says Essentials combines Inspector and CSPM features into one per-resource price. So compare it with what you pay for those two today. The cost estimator in the Security Hub console does this comparison using your own usage. Any GuardDuty and Inspector features that Essentials doesn't include keep their own billing, and add-ons such as Threat Analytics and Lambda Code Scanning cost extra.

Essentials is an easy choice if you need something only it has: unused access findings, network scanning or a resource inventory. If you don't, use the free trial to find out whether joined-up findings would change what you fix first. Turn it on in one busy account and see if the exposure findings change your team's priorities.

## Code and alert rules written for CSPM won't match

The two services use different field names for the same thing:

| | ASFF (Security Hub CSPM) | OCSF (Security Hub) |
|---|---|---|
| Severity | `Severity.Label`: `"CRITICAL"` | `severity`: `"Critical"` |
| Account | `AwsAccountId` | `cloud.account.uid` |
| Status | `Workflow.Status` | `status` |

A parser that looks for `Severity.Label` won't find anything in an OCSF finding. Depending on how it's written, it may skip the finding and show no error.

EventBridge rules have the same problem. Both services send events with the source `aws.securityhub`, so a rule that only checks the source gets events from both. Check the detail type as well. CSPM uses `Security Hub Findings - Imported`, and Security Hub uses `Findings Imported V2`. This rule catches new Critical findings from Security Hub:

```json
{
  "source": ["aws.securityhub"],
  "detail-type": ["Findings Imported V2"],
  "detail": {
    "findings": {
      "severity": ["Critical"],
      "status": ["New"]
    }
  }
}
```

Each time a finding is updated, Security Hub sends another event. So a finding that stays New can alert you again and again. Change its status when someone starts working on it. Before you rely on a rule, test it against a real event, for example with `aws events test-event-pattern`.

## Some things don't happen on their own

- Linking a Region to a home Region doesn't copy its old findings. Each finding moves over only after its next update.
- Automation rules only apply to findings that arrive or change after you create the rule.
- CSPM deletes active findings 90 days after their last update. To keep a full record, send findings somewhere else with an EventBridge rule.

Name the plan every time you turn on Security Hub, whether in the CLI, a script or an organization policy. Then turn on CSPM next to it and check that your GuardDuty and Inspector findings arrive.

## Related posts

- [Amazon Inspector: why empty lists and CRITICAL labels mislead you](/blog/amazon-inspector-guide/)
- [How Amazon GuardDuty works, and where it goes blind](/blog/amazon-guardduty-blind-spots/)
